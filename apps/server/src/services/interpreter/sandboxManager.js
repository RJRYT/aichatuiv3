import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { storeArtifact, guessMimeType } from './artifactStore.js';
import { listConversationUploadMetadata, getConversationUploads } from './uploadStore.js';
import { EXECUTION_LIMITS, getVercelSandboxConfig } from './executionSchemas.js';
import logger from '../../utils/logger.js';
import { createWorkspaceFile, deleteWorkspaceFile } from '../workspace/workspaceManager.js';

const log = logger.child({ component: 'vercel-sandbox' });
const active = new Map();
const sandboxLocks = new Map();
const pythonEnvironmentCache = new Map();
let shuttingDown = false;
const WORKSPACE_NAME = 'nemotron-workspace';
const INPUT_MANIFEST_NAME = '.nemotron-inputs.json';
const FILE_INDEX_PREFIX = '__NEMOTRON_FILE_INDEX__:';
const DEPENDENCY_INDEX_PREFIX = '__NEMOTRON_DEPENDENCIES__:';
const DEFAULT_PACKAGE_INSTALL_TIMEOUT_MS = 180_000;
const SANDBOX_STOP_TIMEOUT_MS = 15_000;

// Only known, commonly used Python import names are mapped to PyPI projects.
// Unknown imports are never blindly sent to PyPI (which could install a typo-squatted package).
const PYTHON_IMPORT_PACKAGES = Object.freeze({
  numpy: 'numpy',
  pandas: 'pandas',
  matplotlib: 'matplotlib',
  scipy: 'scipy',
  seaborn: 'seaborn',
  plotly: 'plotly',
  PIL: 'Pillow',
  cv2: 'opencv-python-headless',
  sklearn: 'scikit-learn',
  openpyxl: 'openpyxl',
  xlsxwriter: 'XlsxWriter',
  reportlab: 'reportlab',
  docx: 'python-docx',
  pptx: 'python-pptx',
  pypdf: 'pypdf',
  PyPDF2: 'PyPDF2',
  requests: 'requests',
  bs4: 'beautifulsoup4',
  lxml: 'lxml',
  yaml: 'PyYAML',
  sympy: 'sympy',
  statsmodels: 'statsmodels',
  sqlalchemy: 'SQLAlchemy',
  pymongo: 'pymongo',
  dateutil: 'python-dateutil',
  pytz: 'pytz',
  httpx: 'httpx',
  aiohttp: 'aiohttp',
  flask: 'Flask',
  fastapi: 'fastapi',
  pydantic: 'pydantic',
  rich: 'rich',
  tabulate: 'tabulate',
  markdown: 'Markdown',
  qrcode: 'qrcode[pil]',
  barcode: 'python-barcode',
  imageio: 'imageio',
  tifffile: 'tifffile',
  skimage: 'scikit-image',
  networkx: 'networkx',
  nltk: 'nltk',
  wordcloud: 'wordcloud',
});

const PYTHON_DEPENDENCY_SCANNER = String.raw`
import ast, importlib.util, json, sys
prefix = '__NEMOTRON_DEPENDENCIES__:'
script_path = sys.argv[1]
package_map = json.loads(sys.argv[2])
try:
    with open(script_path, 'r', encoding='utf-8') as source_file:
        tree = ast.parse(source_file.read(), filename=script_path)
except (OSError, SyntaxError) as error:
    print(prefix + json.dumps({'error': str(error), 'packages': [], 'unmapped': []}))
    raise SystemExit(0)
roots = set()
for node in ast.walk(tree):
    if isinstance(node, ast.Import):
        roots.update(alias.name.split('.')[0] for alias in node.names)
    elif isinstance(node, ast.ImportFrom) and node.module:
        roots.add(node.module.split('.')[0])
missing = []
unmapped = []
for root in sorted(roots):
    if root in getattr(sys, 'stdlib_module_names', ()):
        continue
    try:
        spec = importlib.util.find_spec(root)
    except (ImportError, ValueError, ModuleNotFoundError):
        spec = None
    if spec is None:
        package = package_map.get(root)
        if package:
            missing.append(package)
        else:
            unmapped.append(root)
print(prefix + json.dumps({'packages': sorted(set(missing)), 'unmapped': unmapped}, separators=(',', ':')))
`;
const PRIVATE_SUBNETS = [
  '0.0.0.0/8',
  '10.0.0.0/8',
  '100.64.0.0/10',
  '127.0.0.0/8',
  '169.254.0.0/16',
  '172.16.0.0/12',
  '192.0.0.0/24',
  '192.0.2.0/24',
  '192.88.99.0/24',
  '192.168.0.0/16',
  '198.18.0.0/15',
  '198.51.100.0/24',
  '203.0.113.0/24',
  '224.0.0.0/4',
  '240.0.0.0/4',
];

function sandboxNameFor(userId, chatId, executionId, runtime = 'python') {
  const identity = `${runtime === 'python' ? '' : `${runtime}:`}${chatId ? `chat:${chatId}` : `execution:${executionId}`}`;
  const digest = createHash('sha256').update(`${userId}:${identity}`).digest('hex').slice(0, 32);
  return `nemotron-${digest}`;
}

function authOptions(config) {
  return config.authMode === 'access-token'
    ? { token: config.token, teamId: config.teamId, projectId: config.projectId }
    : {};
}

function networkPolicy(config) {
  if (config.networkMode === 'deny-all') return 'deny-all';
  // Allow public HTTPS/HTTP workloads and package installation, but block
  // private, loopback, link-local and other reserved address ranges.
  return { allow: ['*'], subnets: { deny: PRIVATE_SUBNETS } };
}

async function getSandbox({ userId, chatId, executionId, signal, runtime = 'python', runtimeKey = runtime, sandboxCredentials = {} }) {
  const sandboxEnv = { ...process.env, ...(sandboxCredentials?.token ? { VERCEL_TOKEN: sandboxCredentials.token } : {}), ...(sandboxCredentials?.teamId ? { VERCEL_TEAM_ID: sandboxCredentials.teamId } : {}), ...(sandboxCredentials?.projectId ? { VERCEL_PROJECT_ID: sandboxCredentials.projectId } : {}) };
  const config = getVercelSandboxConfig(sandboxEnv);
  if (runtime === 'node') {
    const nodeImage = String(process.env.VERCEL_NODE_SANDBOX_IMAGE || '').trim();
    if (!nodeImage) throw Object.assign(new Error('The isolated Node.js/terminal sandbox image is not configured.'), { status: 503 });
    config.image = nodeImage;
  }
  if (!config.configured) {
    throw Object.assign(
      new Error(
        'The isolated execution service is not configured. Contact the administrator to enable code execution.'
      ),
      { status: 503 }
    );
  }
  const { Sandbox } = await import('@vercel/sandbox');
  const name = sandboxNameFor(userId, chatId, executionId, runtimeKey);
  const options = {
    name,
    ...authOptions(config),
    image: config.image,
    resources: { vcpus: config.vcpus },
    timeout: Math.min(
      config.timeoutMs +
        (config.packageInstallTimeoutMs || DEFAULT_PACKAGE_INSTALL_TIMEOUT_MS) +
        60_000,
      45 * 60 * 1000
    ),
    persistent: true,
    snapshotExpiration: config.snapshotExpirationMs,
    keepLastSnapshots: { count: 1 },
    networkPolicy: networkPolicy(config),
    resume: true,
    ...(config.region ? { region: config.region } : {}),
  };
  const sandbox = await Sandbox.getOrCreate({ ...options, signal });
  if (signal?.aborted) {
    try {
      await sandbox.stop({ signal: AbortSignal.timeout(SANDBOX_STOP_TIMEOUT_MS) });
    } catch {}
    throw Object.assign(new Error('Sandbox startup was cancelled.'), { name: 'AbortError' });
  }
  try {
    await sandbox.update(
      {
        networkPolicy: networkPolicy(config),
        resources: { vcpus: config.vcpus },
        timeout: Math.min(
          config.timeoutMs +
            (config.packageInstallTimeoutMs || DEFAULT_PACKAGE_INSTALL_TIMEOUT_MS) +
            60_000,
          45 * 60 * 1000
        ),
      },
      { signal }
    );
    if (signal?.aborted)
      throw Object.assign(new Error('Sandbox startup was cancelled.'), { name: 'AbortError' });
  } catch (error) {
    try {
      await sandbox.stop({ signal: AbortSignal.timeout(SANDBOX_STOP_TIMEOUT_MS) });
    } catch {}
    throw error;
  }
  return { sandbox, name, config };
}

function abortError(signal) {
  return (
    signal?.reason ||
    Object.assign(new Error('The operation was cancelled.'), { name: 'AbortError' })
  );
}

function waitForSignal(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(abortError(signal));
  return new Promise((resolve, reject) => {
    const cleanup = () => signal.removeEventListener('abort', onAbort);
    const onAbort = () => {
      cleanup();
      reject(abortError(signal));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    Promise.resolve(promise).then(
      (value) => {
        cleanup();
        resolve(value);
      },
      (error) => {
        cleanup();
        reject(error);
      }
    );
  });
}

async function withSandboxLock(name, callback, signal) {
  const previous = sandboxLocks.get(name) || Promise.resolve();
  let unlock;
  const gate = new Promise((resolve) => {
    unlock = resolve;
  });
  const tail = previous.then(() => gate);
  sandboxLocks.set(name, tail);
  try {
    await waitForSignal(previous, signal);
    if (signal?.aborted) throw abortError(signal);
    return await callback();
  } finally {
    unlock();
    if (sandboxLocks.get(name) === tail) {
      if (signal?.aborted) {
        void tail.then(() => {
          if (sandboxLocks.get(name) === tail) sandboxLocks.delete(name);
        });
      } else sandboxLocks.delete(name);
    }
  }
}

function truncateOutput(value, budget) {
  const buffer = Buffer.from(String(value || ''), 'utf8');
  if (buffer.byteLength <= budget)
    return { text: buffer.toString('utf8'), bytes: buffer.byteLength, truncated: false };
  return {
    text: buffer.subarray(0, budget).toString('utf8') + '\n[output truncated by execution limit]',
    bytes: budget,
    truncated: true,
  };
}

function safeRelativePath(value) {
  const normalized = String(value || '').replaceAll('\\', '/');
  if (
    !normalized ||
    normalized.startsWith('/') ||
    /^[a-zA-Z]:/.test(normalized) ||
    /[\u0000-\u001f<>:\"|?*]/.test(normalized) ||
    normalized.split('/').some((part) => !part || part === '.' || part === '..')
  )
    return null;
  return normalized;
}

function validateWorkspaceSnapshot(workspaceFiles = []) {
  const files = Array.isArray(workspaceFiles) ? workspaceFiles.slice(0, 500) : [];
  const paths = new Set();
  let totalBytes = 0;
  for (const file of files) {
    if (Number(file?.size) === 1 && file?.sha256 === 'd10b36aa74a59bcf4a88185837f658afaf3646eff2bb16c3928d0e9335e945d2') continue;
    const relative = safeRelativePath(file?.path);
    if (!relative) throw new Error('Workspace snapshot contains an unsafe relative path.');
    if (['.venv', 'uploads', 'node_modules', '.npm', '.nemotron-artifacts.json', '.nemotron-inputs.json'].includes(relative.split('/')[0])) throw new Error(`Workspace snapshot uses a reserved runtime path: ${relative}`);
    if (paths.has(relative)) throw new Error(`Workspace snapshot contains a duplicate path: ${relative}`);
    const parts = relative.split('/');
    for (let index = 1; index < parts.length; index++) {
      const parent = parts.slice(0, index).join('/');
      if (paths.has(parent)) throw new Error(`Workspace snapshot path collision: ${parent} is both a file and a parent directory.`);
    }
    if ([...paths].some((existing) => existing.startsWith(`${relative}/`))) throw new Error(`Workspace snapshot path collision: ${relative} is both a file and a parent directory.`);
    paths.add(relative);
    totalBytes += Buffer.byteLength(String(file.content || ''), 'utf8');
    if (totalBytes > 20 * 1024 * 1024) throw new Error('Workspace snapshot exceeds the 20 MB runtime transfer limit.');
  }
  return files.filter((file) => !(Number(file?.size) === 1 && file?.sha256 === 'd10b36aa74a59bcf4a88185837f658afaf3646eff2bb16c3928d0e9335e945d2'));
}

function safeArtifactName(relativePath) {
  const basename = path.posix.basename(relativePath);
  let clean = basename
    .normalize('NFKC')
    .replace(/[^a-zA-Z0-9._ -]/g, '_')
    .replace(/^\.+/, '')
    .slice(0, 120);
  if (clean && !/^[a-zA-Z0-9]/.test(clean)) clean = `file${clean}`;
  return clean || `generated-${randomUUID().slice(0, 8)}.bin`;
}

const FILE_SCANNER = String.raw`
import hashlib, json, os, stat
manifest_path='.nemotron-artifacts.json'
try:
    with open(manifest_path,'r',encoding='utf-8') as handle:
        known=json.load(handle)
    if not isinstance(known,dict): known={}
except (OSError, ValueError, TypeError):
    known={}
items=[]
ignored={'.git','.venv','venv','node_modules','__pycache__','.cache','uploads','.ssh','.aws','.config'}
sensitive_names={'.env','id_rsa','id_ed25519','authorized_keys','known_hosts','credentials.json','service-account.json'}
total=0
skipped=0
seen=set()
for root, dirs, files in os.walk('.', topdown=True, followlinks=False):
    dirs[:] = [d for d in dirs if d not in ignored and not os.path.islink(os.path.join(root,d))]
    for filename in files:
        full=os.path.join(root,filename)
        try:
            info=os.lstat(full)
            if not stat.S_ISREG(info.st_mode):
                continue
            rel=os.path.relpath(full,'.').replace(os.sep,'/')
            if rel in (manifest_path,'.nemotron-inputs.json') or rel.startswith('../') or rel == '..':
                continue
            seen.add(rel)
            lower_name=filename.lower()
            if lower_name in sensitive_names or lower_name.startswith('.env.') or lower_name.endswith(('.pem','.key','.p12','.pfx')):
                skipped += 1
                continue
            if info.st_size > 20971520:
                skipped += 1
                continue
            digest=hashlib.sha256()
            with open(full,'rb') as handle:
                for chunk in iter(lambda: handle.read(1024*1024),b''):
                    digest.update(chunk)
            checksum=digest.hexdigest()
            if known.get(rel) == checksum:
                continue
            if len(items) >= 500 or total + info.st_size > 20971520:
                skipped += 1
                continue
            items.append({'path':rel,'size':info.st_size,'sha256':checksum})
            total += info.st_size
        except (OSError, ValueError):
            skipped += 1
deleted=[name for name in known if name not in seen]
print('__NEMOTRON_FILE_INDEX__:' + json.dumps({'files':items,'known':known,'deleted':deleted,'skipped':skipped}, separators=(',',':')))
`;

const NODE_FILE_SCANNER = String.raw`
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const prefix = '__NEMOTRON_FILE_INDEX__:';
let known = {};
try { known = JSON.parse(fs.readFileSync('.nemotron-artifacts.json', 'utf8')); if (!known || typeof known !== 'object' || Array.isArray(known)) known = {}; } catch {}
const ignored = new Set(['.git','.venv','venv','node_modules','__pycache__','.cache','uploads','.ssh','.aws','.config']);
const sensitive = new Set(['.env','id_rsa','id_ed25519','authorized_keys','known_hosts','credentials.json','service-account.json']);
const items = [], seen = new Set(); let total = 0, skipped = 0;
function walk(directory) {
  let entries = [];
  try { entries = fs.readdirSync(directory, { withFileTypes: true }); } catch { skipped++; return; }
  for (const entry of entries) {
    const full = path.join(directory, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) { if (!ignored.has(entry.name)) walk(full); continue; }
    if (!entry.isFile()) continue;
    const relative = path.relative('.', full).split(path.sep).join('/');
    if (relative === '.nemotron-artifacts.json' || relative === '.nemotron-inputs.json' || relative.startsWith('../')) continue;
    seen.add(relative);
    const lower = entry.name.toLowerCase();
    if (sensitive.has(lower) || lower.startsWith('.env.') || /\.(pem|key|p12|pfx)$/i.test(lower)) { skipped++; continue; }
    try {
      const stat = fs.lstatSync(full);
      if (stat.size > 20971520) { skipped++; continue; }
      const digest = crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex');
      if (known[relative] === digest) continue;
      if (items.length >= 500 || total + stat.size > 20971520) { skipped++; continue; }
      items.push({ path: relative, size: stat.size, sha256: digest }); total += stat.size;
    } catch { skipped++; }
  }
}
walk('.');
const deleted = Object.keys(known).filter((name) => !seen.has(name));
console.log(prefix + JSON.stringify({ files: items, known, deleted, skipped }));
`;

async function ensureSandboxDirectory(sandbox, directoryPath, signal) {
  // Vercel Sandbox mkDir is not idempotent: it returns HTTP 400 when a
  // persistent workspace already exists after a snapshot is resumed.
  // `mkdir -p` safely handles both first creation and subsequent resumes.
  const result = await sandbox.runCommand({
    cmd: 'mkdir',
    args: ['-p', '--', directoryPath],
    cwd: sandbox.cwd || '/',
    timeoutMs: 10_000,
    signal,
  });
  if (result.exitCode !== 0) {
    const details = await readCommandOutput(result, 'stderr');
    throw new Error(
      `Could not ensure sandbox directory ${directoryPath}: ${details || `exit code ${result.exitCode}`}`
    );
  }
}

function normalizeSandboxFileBytes(value) {
  if (Buffer.isBuffer(value)) return Buffer.from(value);
  if (value instanceof Uint8Array)
    return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  if (value instanceof ArrayBuffer) return Buffer.from(value);
  if (value && typeof value === 'object') {
    if (value.buffer && (Buffer.isBuffer(value.buffer) || value.buffer instanceof Uint8Array)) {
      const backing = value.buffer;
      const length = Number.isInteger(value.position) ? value.position : backing.byteLength;
      if (length >= 0 && length <= backing.byteLength)
        return Buffer.from(backing.buffer, backing.byteOffset, length);
    }
    if (typeof value.value === 'function') {
      const unwrapped = value.value(true);
      if (Buffer.isBuffer(unwrapped) || unwrapped instanceof Uint8Array)
        return Buffer.from(unwrapped);
    }
  }
  throw new Error('Sandbox returned an unsupported file byte representation.');
}

async function syncConversationUploads({ sandbox, workspacePath, userId, chatId, signal }) {
  if (!chatId) return [];
  const metadata = await listConversationUploadMetadata(userId, chatId);
  if (!metadata.length) return [];
  const uploads = await getConversationUploads(
    userId,
    chatId,
    metadata.map((file) => file.uploadId)
  );
  const byId = new Map(uploads.map((file) => [file.uploadId, file]));
  const uploadDirectory = path.posix.join(workspacePath, 'uploads');
  await ensureSandboxDirectory(sandbox, uploadDirectory, signal);
  const filesToWrite = [];
  const mounted = [];

  for (const item of metadata) {
    const file = byId.get(item.uploadId);
    if (!file)
      throw new Error(
        `Uploaded file "${item.name}" is missing from storage. Please attach it again.`
      );
    const bytes = normalizeSandboxFileBytes(file.data);
    if (bytes.byteLength !== Number(item.size)) {
      throw new Error(
        `Uploaded file "${item.name}" is incomplete (expected ${item.size} bytes, received ${bytes.byteLength}). Please attach it again.`
      );
    }
    const digest = createHash('sha256').update(bytes).digest('hex');
    if (item.sha256 && digest !== item.sha256) {
      throw new Error(
        `Uploaded file "${item.name}" failed its SHA-256 integrity check. Please attach it again.`
      );
    }
    const targetPath = path.posix.join(workspacePath, item.sandboxPath);
    let alreadyMounted = false;
    try {
      const existing = await sandbox.readFileToBuffer({ path: targetPath });
      if (existing) {
        const remoteBytes = normalizeSandboxFileBytes(existing);
        alreadyMounted =
          remoteBytes.byteLength === bytes.byteLength &&
          createHash('sha256').update(remoteBytes).digest('hex') === digest;
      }
    } catch {
      alreadyMounted = false;
    }
    if (!alreadyMounted) filesToWrite.push({ path: targetPath, content: bytes, mode: 0o600 });
    mounted.push({
      uploadId: item.uploadId,
      name: item.name,
      mimeType: item.mimeType,
      size: bytes.byteLength,
      sha256: digest,
      path: item.sandboxPath,
      mounted: true,
    });
  }

  if (filesToWrite.length) {
    await sandbox.writeFiles(filesToWrite, { signal });
    for (const expected of filesToWrite) {
      const verify = await sandbox.readFileToBuffer({ path: expected.path });
      if (!verify)
        throw new Error(
          `Uploaded file "${path.posix.basename(expected.path)}" was not readable after mounting.`
        );
      const actual = normalizeSandboxFileBytes(verify);
      const expectedBytes = normalizeSandboxFileBytes(expected.content);
      if (
        actual.byteLength !== expectedBytes.byteLength ||
        createHash('sha256').update(actual).digest('hex') !==
          createHash('sha256').update(expectedBytes).digest('hex')
      ) {
        throw new Error(
          `Uploaded file "${path.posix.basename(expected.path)}" failed verification after mounting.`
        );
      }
    }
  }

  // The manifest is informational only; each execution verifies the actual
  // remote bytes, so stale snapshots or previously empty files are repaired.
  const manifest = Object.fromEntries(
    mounted.map((file) => [
      file.uploadId,
      {
        path: file.path,
        size: file.size,
        sha256: file.sha256,
      },
    ])
  );
  await sandbox.writeFiles(
    [
      {
        path: path.posix.join(workspacePath, INPUT_MANIFEST_NAME),
        content: Buffer.from(JSON.stringify(manifest), 'utf8'),
        mode: 0o600,
      },
    ],
    { signal }
  );
  return mounted;
}

async function collectWorkspaceArtifacts({
  sandbox,
  workspacePath,
  userId,
  chatId,
  executionId,
  signal,
  archiveOnly = false,
  scannerRuntime = 'python',
}) {
  const indexResult = await sandbox.runCommand({
    cmd: scannerRuntime === 'node' ? 'node' : 'python3',
    args: scannerRuntime === 'node' ? ['-e', NODE_FILE_SCANNER] : ['-c', FILE_SCANNER],
    cwd: workspacePath,
    timeoutMs: 20_000,
    signal,
  });
  const indexOutput = await indexResult.stdout();
  const marker = indexOutput.split(/\r?\n/).find((line) => line.startsWith(FILE_INDEX_PREFIX));
  if (!marker) throw new Error('Could not enumerate files generated in the Python workspace.');
  const index = JSON.parse(marker.slice(FILE_INDEX_PREFIX.length));
  const artifacts = [];
  const warnings = [];
  const known = index.known && typeof index.known === 'object' ? index.known : {};
  let totalBytes = 0;
  if (!archiveOnly && chatId) {
    for (const deletedPath of (index.deleted || []).slice(0, 500)) {
      try { await deleteWorkspaceFile(userId, chatId, deletedPath); delete known[deletedPath]; }
      catch (error) { warnings.push(`${deletedPath}: workspace deletion sync failed: ${error.message}`); }
    }
  }
  for (const entry of index.files || []) {
    const relativePath = safeRelativePath(entry.path);
    if (archiveOnly && relativePath && !/\.zip$/i.test(relativePath)) {
      known[relativePath] = String(entry.sha256 || '');
      continue;
    }
    const size = Number(entry.size);
    if (!relativePath || !Number.isInteger(size) || size < 0 || size > 20 * 1024 * 1024) continue;
    const sandboxBytes = await sandbox.readFileToBuffer({
      path: path.posix.join(workspacePath, relativePath),
    });
    if (!sandboxBytes) {
      warnings.push(`${relativePath}: sandbox returned no file data`);
      continue;
    }
    const buffer = Buffer.isBuffer(sandboxBytes)
      ? sandboxBytes
      : Buffer.from(
          sandboxBytes.buffer || sandboxBytes,
          sandboxBytes.byteOffset || 0,
          sandboxBytes.byteLength
        );
    if (buffer.byteLength !== size) {
      warnings.push(
        `${relativePath}: expected ${size} bytes but received ${buffer.byteLength}; file was not saved`
      );
      continue;
    }
    const actualSha256 = createHash('sha256').update(buffer).digest('hex');
    if (entry.sha256 && actualSha256 !== entry.sha256) {
      warnings.push(
        `${relativePath}: checksum mismatch while retrieving from sandbox; file was not saved`
      );
      continue;
    }
    if (actualSha256 && !archiveOnly && chatId && size <= 1024 * 1024) {
      try {
        const text = new TextDecoder('utf-8', { fatal: true }).decode(buffer);
        await createWorkspaceFile(userId, chatId, relativePath, text, { overwrite: true });
        known[relativePath] = String(entry.sha256 || actualSha256);
      } catch (error) {
        warnings.push(`${relativePath}: workspace sync skipped: ${error.message}`);
      }
    }
    if (size === 0) { known[relativePath] = String(entry.sha256 || actualSha256); continue; }
    if (size > EXECUTION_LIMITS.maxArtifactFileBytes || totalBytes + size > EXECUTION_LIMITS.maxArtifactBytes) {
      warnings.push(`${relativePath}: workspace sync completed where applicable, but the File Library artifact limit was reached.`);
      continue;
    }
    try {
      const artifact = await storeArtifact({
        ownerId: userId,
        chatId,
        executionId,
        name: safeArtifactName(relativePath),
        relativePath,
        content: buffer,
        mimeType: guessMimeType(relativePath),
      });
      artifacts.push(artifact);
      known[relativePath] = String(entry.sha256 || '');
      totalBytes += buffer.byteLength;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      warnings.push(`${relativePath}: ${message}`);
      log.warn('Generated file could not be added to the library', {
        userId,
        executionId,
        relativePath,
        error: message,
      });
    }
  }
  try {
    await sandbox.writeFiles(
      [
        {
          path: path.posix.join(workspacePath, '.nemotron-artifacts.json'),
          content: Buffer.from(JSON.stringify(known), 'utf8'),
          mode: 0o600,
        },
      ],
      { signal }
    );
  } catch (error) {
    warnings.push(
      `Artifact manifest could not be updated: ${error instanceof Error ? error.message : String(error)}`
    );
  }
  return { artifacts, skipped: Number(index.skipped || 0), warnings };
}

async function readCommandOutput(command, stream) {
  try {
    return await command[stream]();
  } catch (error) {
    return `[Unable to read ${stream}: ${error instanceof Error ? error.message : String(error)}]`;
  }
}

async function ensurePythonEnvironment(sandbox, workspacePath, signal, sandboxName = '') {
  const pythonPath = path.posix.join(workspacePath, '.venv', 'bin', 'python');
  if (sandboxName && Date.now() - Number(pythonEnvironmentCache.get(sandboxName) || 0) < 10 * 60_000) return pythonPath;
  const checkCode = `import os,sys; sys.exit(0 if os.path.isfile(${JSON.stringify(pythonPath)}) else 1)`;
  const check = await sandbox.runCommand({
    cmd: 'python3',
    args: ['-c', checkCode],
    cwd: workspacePath,
    timeoutMs: 5_000,
    signal,
  });
  if (check.exitCode === 0) { if (sandboxName) pythonEnvironmentCache.set(sandboxName, Date.now()); return pythonPath; }
  const created = await sandbox.runCommand({
    cmd: 'python3',
    args: ['-m', 'venv', path.posix.join(workspacePath, '.venv')],
    cwd: workspacePath,
    timeoutMs: 60_000,
    signal,
  });
  if (created.exitCode !== 0) {
    const details = await readCommandOutput(created, 'stderr');
    throw new Error(
      `Could not initialize the conversation Python environment: ${details || `exit code ${created.exitCode}`}`
    );
  }
  if (sandboxName) pythonEnvironmentCache.set(sandboxName, Date.now());
  return pythonPath;
}

async function installMissingPythonDependencies({
  sandbox,
  pythonPath,
  scriptPath,
  sourceCode,
  workspacePath,
  timeoutMs,
  signal,
}) {
  // Most short scripts use only the standard library. Inspect the already
  // available source string rather than launching another sandbox process.
  if (!/^\s*(?:from|import)\s+/m.test(String(sourceCode || ''))) {
    return { installedPackages: [], unmappedImports: [] };
  }
  const scan = await sandbox.runCommand({
    cmd: pythonPath,
    args: ['-c', PYTHON_DEPENDENCY_SCANNER, scriptPath, JSON.stringify(PYTHON_IMPORT_PACKAGES)],
    cwd: workspacePath,
    timeoutMs: 8_000,
    signal,
  });
  const scanStdout = await readCommandOutput(scan, 'stdout');
  const marker = scanStdout.split(/\r?\n/).find((line) => line.startsWith(DEPENDENCY_INDEX_PREFIX));
  if (scan.exitCode !== 0 || !marker) {
    const details = await readCommandOutput(scan, 'stderr');
    throw new Error(
      `Could not inspect Python imports before execution: ${details || scanStdout || `exit code ${scan.exitCode}`}`
    );
  }
  const index = JSON.parse(marker.slice(DEPENDENCY_INDEX_PREFIX.length));
  // A syntax error is a Python runtime concern, not a dependency-policy
  // failure. Let CPython return its native traceback instead of rejecting the
  // model-generated source in this preflight phase.
  if (index.error)
    return { installedPackages: [], unmappedImports: [] };
  const packages = Array.isArray(index.packages)
    ? index.packages.filter(
        (value) =>
          typeof value === 'string' && /^[A-Za-z0-9_.+-]+(?:\[[A-Za-z0-9_,.-]+\])?$/.test(value)
      )
    : [];
  if (!packages.length)
    return {
      installedPackages: [],
      unmappedImports: Array.isArray(index.unmapped) ? index.unmapped : [],
    };

  const install = await sandbox.runCommand({
    cmd: pythonPath,
    args: [
      '-m',
      'pip',
      'install',
      '--disable-pip-version-check',
      '--no-input',
      '--prefer-binary',
      ...packages,
    ],
    cwd: workspacePath,
    timeoutMs,
    signal,
  });
  if (install.exitCode !== 0) {
    const details = await readCommandOutput(install, 'stderr');
    const output = await readCommandOutput(install, 'stdout');
    throw new Error(
      `Could not install required Python package(s) ${packages.join(', ')}: ${(details || output || `pip exited with code ${install.exitCode}`).slice(-6000)}`
    );
  }
  return {
    installedPackages: packages,
    unmappedImports: Array.isArray(index.unmapped) ? index.unmapped : [],
  };
}

export async function executeWithVercelSandbox({
  code,
  userId,
  chatId = '',
  executionId,
  signal,
  archiveOnly = false,
  workspaceFiles = [],
  getSandbox: getSandboxOverride = getSandbox,
  sandboxCredentials = {},
}) {
  const id = executionId || randomUUID();
  if (shuttingDown)
    throw Object.assign(
      new Error('Python execution is unavailable while the server is shutting down.'),
      { status: 503 }
    );
  const startedAt = Date.now();
  const uid = String(userId);
  const sandboxEnv = { ...process.env, ...(sandboxCredentials?.token ? { VERCEL_TOKEN: sandboxCredentials.token } : {}), ...(sandboxCredentials?.teamId ? { VERCEL_TEAM_ID: sandboxCredentials.teamId } : {}), ...(sandboxCredentials?.projectId ? { VERCEL_PROJECT_ID: sandboxCredentials.projectId } : {}) };
  const config = getVercelSandboxConfig(sandboxEnv);
  if (!config.configured) {
    throw Object.assign(
      new Error(
        'The isolated execution service is not configured. Contact the administrator to enable code execution.'
      ),
      { status: 503 }
    );
  }
  if (signal?.aborted)
    return {
      executionId: id,
      status: 'cancelled',
      stdout: '',
      stderr: 'Execution cancelled before it started.',
      exitCode: null,
      durationMs: 0,
      artifacts: [],
      provider: 'vercel-sandbox',
    };
  const jobKey = `${uid}:${id}`;
  if (active.has(jobKey))
    return {
      executionId: id,
      status: 'failed',
      stdout: '',
      stderr: 'This execution ID is already active. Use a unique executionId for each request.',
      exitCode: 1,
      durationMs: 0,
      artifacts: [],
      provider: 'vercel-sandbox',
    };

  const resolvedChatId = String(chatId || '');
  const sandboxName = sandboxNameFor(uid, resolvedChatId, id);
  const controller = new AbortController();
  const job = { userId: uid, sandboxName, controller, cancelled: false, command: null };
  const abortFromCaller = () => {
    job.cancelled = true;
    controller.abort(abortError(signal));
  };
  signal?.addEventListener('abort', abortFromCaller, { once: true });
  active.set(jobKey, job);

  let sandbox;
  let workspacePath = '';
  let artifactsCollected = false;
  let stdout = '';
  let stderr = '';
  let exitCode = null;
  let status = 'failed';
  let artifacts = [];
  let inputFiles = [];
  let fileWarnings = 0;
  let installedPackages = [];
  try {
    const result = await withSandboxLock(
      sandboxName,
      async () => {
        if (job.cancelled)
          throw Object.assign(new Error('Execution cancelled before sandbox startup.'), {
            name: 'AbortError',
          });
        const created = await getSandboxOverride({
          userId: uid,
          chatId: resolvedChatId,
          executionId: id,
          signal: controller.signal,
          sandboxCredentials,
        });
        sandbox = created.sandbox;
        if (job.cancelled || controller.signal.aborted)
          throw Object.assign(new Error('Execution cancelled during sandbox startup.'), {
            name: 'AbortError',
          });
        const runtimeConfig = created.config || config;
        workspacePath = path.posix.join(sandbox.cwd || '/vercel/sandbox', WORKSPACE_NAME);
        await ensureSandboxDirectory(sandbox, workspacePath, controller.signal);
        // Rebuild the project view from the durable workspace snapshot while
        // retaining only the Python virtual environment between executions.
        const cleanup = await sandbox.runCommand({ cmd: 'find', args: ['.', '-mindepth', '1', '-maxdepth', '1', '!', '-name', '.venv', '-exec', 'rm', '-rf', '--', '{}', '+'], cwd: workspacePath, timeoutMs: 10000, signal: controller.signal });
        if (cleanup.exitCode !== 0) throw new Error(`Could not prepare a clean Python workspace: ${await readCommandOutput(cleanup, 'stderr')}`);
        inputFiles = await syncConversationUploads({
          sandbox,
          workspacePath,
          userId: uid,
          chatId: resolvedChatId,
          signal: controller.signal,
        });
        const sourceFiles = validateWorkspaceSnapshot(workspaceFiles);
        const sourceWrites = sourceFiles.map((file) => {
          const relative = safeRelativePath(file.path);
          if (!relative) throw new Error('A workspace snapshot contains an unsafe path.');
          return { path: path.posix.join(workspacePath, relative), content: Buffer.from(String(file.content || ''), 'utf8'), mode: 0o600 };
        });
        const directories = [...new Set(sourceWrites.map((file) => path.posix.dirname(file.path)))];
        for (const directory of directories) await ensureSandboxDirectory(sandbox, directory, controller.signal);
        if (sourceWrites.length) await sandbox.writeFiles(sourceWrites, { signal: controller.signal });
        const sourceManifest = Object.fromEntries(sourceFiles.filter((file) => file.sha256).map((file) => [file.path, file.sha256]));
        await sandbox.writeFiles([{ path: path.posix.join(workspacePath, '.nemotron-artifacts.json'), content: Buffer.from(JSON.stringify(sourceManifest), 'utf8'), mode: 0o600 }], { signal: controller.signal });
        const pythonPath = await ensurePythonEnvironment(sandbox, workspacePath, controller.signal, sandboxName);
        const scriptPath = `/tmp/nemotron-${id.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 80)}.py`;
        await sandbox.writeFiles(
          [{ path: scriptPath, content: Buffer.from(code, 'utf8'), mode: 0o600 }],
          { signal: controller.signal }
        );
        if (job.cancelled)
          throw Object.assign(new Error('Execution cancelled before Python started.'), {
            name: 'AbortError',
          });

        const dependencySetup = await installMissingPythonDependencies({
          sandbox,
          pythonPath,
          scriptPath,
          sourceCode: code,
          workspacePath,
          timeoutMs: runtimeConfig.packageInstallTimeoutMs || DEFAULT_PACKAGE_INSTALL_TIMEOUT_MS,
          signal: controller.signal,
        });
        installedPackages = dependencySetup.installedPackages;
        if (job.cancelled)
          throw Object.assign(
            new Error('Execution cancelled during Python dependency installation.'),
            { name: 'AbortError' }
          );

        job.command = await sandbox.runCommand({
          cmd: pythonPath,
          args: ['-u', scriptPath],
          cwd: workspacePath,
          timeoutMs: runtimeConfig.timeoutMs,
          signal: controller.signal,
        });
        exitCode = job.command.exitCode;
        const [rawStdout, rawStderr] = await Promise.all([
          readCommandOutput(job.command, 'stdout'),
          readCommandOutput(job.command, 'stderr'),
        ]);
        const stdoutBudget = EXECUTION_LIMITS.maxOutputBytes;
        const out = truncateOutput(rawStdout, stdoutBudget);
        const err = truncateOutput(rawStderr, Math.max(0, stdoutBudget - out.bytes));
        stdout = out.text;
        stderr = err.text;
        if (out.truncated || err.truncated) stderr += '\n[Combined output was truncated.]';
        if (job.cancelled || controller.signal.aborted) status = 'cancelled';
        else if (
          (exitCode === 124 || exitCode === 137) &&
          Number(job.command.durationMs || 0) >= runtimeConfig.timeoutMs - 1500
        )
          status = 'timeout';
        else status = exitCode === 0 ? 'completed' : 'failed';

        try {
          const collected = await collectWorkspaceArtifacts({
            sandbox,
            workspacePath,
            userId: uid,
            chatId: resolvedChatId,
            executionId: id,
            archiveOnly,
          });
          artifacts = collected.artifacts;
          fileWarnings = collected.skipped;
          artifactsCollected = true;
          if (collected.warnings.length)
            stderr += `${stderr ? '\n' : ''}File Library save warnings: ${collected.warnings.slice(0, 4).join(' | ')}`;
        } catch (error) {
          log.warn('Workspace artifact collection failed', {
            userId: uid,
            executionId: id,
            error: error instanceof Error ? error.message : String(error),
          });
          stderr += `${stderr ? '\n' : ''}Generated files could not be collected: ${error instanceof Error ? error.message : String(error)}`;
        }
        if (fileWarnings)
          stderr += `${stderr ? '\n' : ''}${fileWarnings} additional file(s) were skipped because the File Library has per-execution limits.`;
        return { status };
      },
      controller.signal
    );
    status = result.status;
  } catch (error) {
    const cancelled = job.cancelled || controller.signal.aborted || error?.name === 'AbortError';
    const timedOut =
      /timed? ?out|timeout|deadline/i.test(String(error?.message || '')) ||
      error?.code === 'COMMAND_TIMEOUT';
    status = cancelled ? 'cancelled' : timedOut ? 'timeout' : 'failed';
    stderr = String(error?.message || error || 'Isolated execution failed.').slice(
      0,
      EXECUTION_LIMITS.maxOutputBytes
    );
    if (sandbox && workspacePath && !artifactsCollected && !shuttingDown) {
      try {
        const collected = await collectWorkspaceArtifacts({
          sandbox,
          workspacePath,
          userId: uid,
          chatId: resolvedChatId,
          executionId: id,
          archiveOnly,
        });
        artifacts = collected.artifacts;
        fileWarnings = collected.skipped;
        artifactsCollected = true;
        if (collected.warnings.length)
          stderr += `${stderr ? '\n' : ''}File Library save warnings: ${collected.warnings.slice(0, 4).join(' | ')}`;
        if (artifacts.length)
          stderr += `\nCollected ${artifacts.length} file(s) generated before the execution stopped.`;
      } catch (collectionError) {
        log.warn('Partial artifact collection after execution interruption failed', {
          userId: uid,
          executionId: id,
          error:
            collectionError instanceof Error ? collectionError.message : String(collectionError),
        });
      }
    }
    log.warn('Vercel Sandbox execution failed', {
      userId: uid,
      executionId: id,
      status,
      error: stderr,
    });
  } finally {
    if (sandbox) {
      try {
        // Stop (do not delete) so Vercel snapshots the conversation workspace.
        // The next tool call resumes it, while the VM is not left running idle.
        await sandbox.stop({ signal: AbortSignal.timeout(SANDBOX_STOP_TIMEOUT_MS) });
      } catch (error) {
        log.warn('Vercel Sandbox stop/snapshot failed', {
          userId: uid,
          executionId: id,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    signal?.removeEventListener('abort', abortFromCaller);
    active.delete(jobKey);
  }

  return {
    executionId: id,
    status,
    stdout,
    stderr,
    exitCode: status === 'completed' ? 0 : status === 'failed' ? (exitCode ?? 1) : null,
    durationMs: Date.now() - startedAt,
    artifacts,
    inputFiles,
    installedPackages,
    provider: 'vercel-sandbox',
    sandbox: {
      name: sandboxName,
      persistentWorkspace: Boolean(resolvedChatId),
      python: 'Python 3.14 (Vercel managed Python image)',
    },
  };
}

export async function executeNodeInSandbox({ command = 'node', args = [], userId, chatId = '', executionId = randomUUID(), signal, timeoutMs = 120000, workspaceFiles = [], sandboxCredentials = {}, runtimeKey = 'node' }) {
  if (shuttingDown) throw Object.assign(new Error('Isolated execution is unavailable while the server is shutting down.'), { status: 503 });
  if (!['node', 'npm', 'npx', 'bash', 'sh'].includes(command)) throw new Error('Runtime command must be node, npm, npx, bash, or sh.');
  if (!Array.isArray(args) || args.length > 64 || args.some((item) => typeof item !== 'string' || item.length > (command === 'bash' || command === 'sh' ? 12000 : 1000))) throw new Error('Runtime arguments are invalid.');
  const sandboxEnv = { ...process.env, ...(sandboxCredentials?.token ? { VERCEL_TOKEN: sandboxCredentials.token } : {}), ...(sandboxCredentials?.teamId ? { VERCEL_TEAM_ID: sandboxCredentials.teamId } : {}), ...(sandboxCredentials?.projectId ? { VERCEL_PROJECT_ID: sandboxCredentials.projectId } : {}) };
  const config = getVercelSandboxConfig(sandboxEnv);
  if (!config.configured) throw Object.assign(new Error('The isolated execution service is not configured.'), { status: 503 });
  if (!process.env.VERCEL_NODE_SANDBOX_IMAGE) throw Object.assign(new Error('Node.js sandbox is not configured. Set VERCEL_NODE_SANDBOX_IMAGE to an approved isolated Node.js sandbox image.'), { status: 503 });
  const uid = String(userId);
  const id = String(executionId || randomUUID());
  const jobKey = `${uid}:${id}`;
  if (active.has(jobKey)) throw new Error('This execution ID is already active.');
  const controller = new AbortController();
  const job = { userId: uid, sandboxName: sandboxNameFor(uid, chatId, id, runtimeKey), controller, cancelled: false, command: null };
  const abortFromCaller = () => { job.cancelled = true; controller.abort(abortError(signal)); };
  signal?.addEventListener('abort', abortFromCaller, { once: true });
  if (signal?.aborted) abortFromCaller();
  active.set(jobKey, job);
  let sandbox;
  let workspacePath = '';
  let artifacts = [];
  let fileWarnings = [];
  let artifactsCollected = false;
  const startedAt = Date.now();
  let status = 'failed', stdout = '', stderr = '', exitCode = null;
  try {
    await withSandboxLock(job.sandboxName, async () => {
      const created = await getSandbox({ userId: uid, chatId: String(chatId || ''), executionId: id, signal: controller.signal, runtime: 'node', runtimeKey, sandboxCredentials });
      sandbox = created.sandbox;
      workspacePath = path.posix.join(sandbox.cwd || '/vercel/sandbox', WORKSPACE_NAME);
      await ensureSandboxDirectory(sandbox, workspacePath, controller.signal);
      // Keep dependency caches, but replace source files with the durable workspace snapshot.
      const cleanup = await sandbox.runCommand({ cmd: 'find', args: ['.', '-mindepth', '1', '-maxdepth', '1', '!', '-name', 'node_modules', '!', '-name', '.npm', '-exec', 'rm', '-rf', '--', '{}', '+'], cwd: workspacePath, timeoutMs: 10000, signal: controller.signal });
      if (cleanup.exitCode !== 0) throw new Error(`Could not prepare a clean execution workspace: ${await readCommandOutput(cleanup, 'stderr')}`);
      const files = validateWorkspaceSnapshot(workspaceFiles);
      const writes = [];
      for (const file of files) {
        const relative = safeRelativePath(file.path);
        if (!relative) throw new Error('Workspace snapshot contains an unsafe path.');
        writes.push({ path: path.posix.join(workspacePath, relative), content: Buffer.from(String(file.content || ''), 'utf8'), mode: 0o600 });
      }
      const dirs = [...new Set(writes.map((file) => path.posix.dirname(file.path)))];
      for (const directory of dirs) await ensureSandboxDirectory(sandbox, directory, controller.signal);
      if (writes.length) await sandbox.writeFiles(writes, { signal: controller.signal });
      const sourceManifest = Object.fromEntries(files.filter((file) => file.sha256).map((file) => [file.path, file.sha256]));
      await sandbox.writeFiles([{ path: path.posix.join(workspacePath, '.nemotron-artifacts.json'), content: Buffer.from(JSON.stringify(sourceManifest), 'utf8'), mode: 0o600 }], { signal: controller.signal });
      if (controller.signal.aborted) throw abortError(controller.signal);
      job.command = await sandbox.runCommand({ cmd: command, args, cwd: workspacePath, timeoutMs: Math.max(10000, Math.min(300000, Number(timeoutMs) || 120000)), signal: controller.signal });
      exitCode = job.command.exitCode;
      stdout = truncateOutput(await readCommandOutput(job.command, 'stdout'), EXECUTION_LIMITS.maxOutputBytes).text;
      stderr = truncateOutput(await readCommandOutput(job.command, 'stderr'), EXECUTION_LIMITS.maxOutputBytes).text;
      status = controller.signal.aborted ? 'cancelled' : exitCode === 0 ? 'completed' : (exitCode === 124 || exitCode === 137 ? 'timeout' : 'failed');
      if (status !== 'cancelled') {
        const collected = await collectWorkspaceArtifacts({ sandbox, workspacePath, userId: uid, chatId: String(chatId || ''), executionId: id, signal: controller.signal, scannerRuntime: 'node' });
        artifacts = collected.artifacts; fileWarnings = collected.warnings; artifactsCollected = true;
      }
    }, controller.signal);
  } catch (error) {
    status = controller.signal.aborted || error?.name === 'AbortError' ? 'cancelled' : /timeout|deadline/i.test(String(error?.message || '')) ? 'timeout' : 'failed';
    stderr = String(error?.message || error).slice(0, EXECUTION_LIMITS.maxOutputBytes);
  } finally {
    if (sandbox && workspacePath && !artifactsCollected && !shuttingDown) {
      try {
        const collected = await collectWorkspaceArtifacts({ sandbox, workspacePath, userId: uid, chatId: String(chatId || ''), executionId: id, signal: controller.signal, scannerRuntime: 'node' });
        artifacts = collected.artifacts; fileWarnings = collected.warnings; artifactsCollected = true;
      } catch (error) { log.warn('Node workspace recovery collection failed', { userId: uid, executionId: id, error: error.message }); }
    }
    if (sandbox) {
      try { await sandbox.stop({ signal: AbortSignal.timeout(SANDBOX_STOP_TIMEOUT_MS) }); }
      catch (error) { log.warn('Node sandbox snapshot failed', { userId: uid, executionId: id, error: error.message }); }
    }
    signal?.removeEventListener('abort', abortFromCaller);
    active.delete(jobKey);
  }
  return { executionId: id, runtime: runtimeKey, status, stdout, stderr, exitCode: status === 'completed' ? 0 : exitCode, durationMs: Date.now() - startedAt, artifacts, fileWarnings, provider: 'vercel-sandbox', sandbox: { persistentWorkspace: Boolean(chatId), imageConfigured: true } };
}

export function executeInSandbox(args) {
  return executeWithVercelSandbox(args);
}

export function cancelExecution(executionId, userId) {
  const item = active.get(`${String(userId)}:${executionId}`);
  if (!item || item.userId !== String(userId)) return false;
  item.cancelled = true;
  item.controller.abort();
  return true;
}

export async function deleteSandboxForChat(userId, chatId) {
  const config = getVercelSandboxConfig();
  if (!config.configured || !chatId) return false;
  let deleted = false;
  for (const runtime of ['python', 'node', 'terminal']) {
    if (runtime === 'python') pythonEnvironmentCache.delete(sandboxNameFor(String(userId), String(chatId), '', runtime));
    const name = sandboxNameFor(String(userId), String(chatId), '', runtime);
    for (const job of active.values()) if (job.sandboxName === name) { job.cancelled = true; job.controller.abort(); }
    try {
      await withSandboxLock(name, async () => {
        const { Sandbox } = await import('@vercel/sandbox');
        const sandbox = await Sandbox.get({ name, ...authOptions(config) });
        await sandbox.delete({ deleteOrphanSnapshots: true });
        deleted = true;
      });
    } catch (error) {
      const message = String(error?.message || error);
      if (!/not found|404|does not exist/i.test(message)) log.warn('Conversation sandbox cleanup failed', { userId: String(userId), chatId: String(chatId), runtime, error: message });
    }
  }
  return deleted;
}

export function getInterpreterStatus() {
  const config = getVercelSandboxConfig();
  return {
    provider: 'vercel-sandbox',
    runtime: 'Isolated microVM · CPython 3.14, Node.js, and Bash',
    configured: config.configured,
    authMode: config.authMode,
    ready: config.configured,
    activeExecutions: active.size,
    vcpus: config.vcpus,
    timeoutMs: config.timeoutMs,
    networkMode: config.networkMode,
    persistentWorkspace: true,
  };
}

export async function closeSandboxManager() {
  shuttingDown = true;
  for (const job of active.values()) {
    job.cancelled = true;
    job.controller.abort();
  }
}

export { sandboxNameFor as getSandboxNameForContext };
