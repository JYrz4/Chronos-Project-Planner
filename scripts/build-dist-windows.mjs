import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { zipSync } from 'fflate';
import { resolveStoragePaths } from './profile.mjs';

const INTEGRITY_NOTICE =
  'Esta comprobacion valida la integridad interna frente a dist-manifest.json; no acredita autenticidad criptografica ni autoria externa del paquete.';

function normalizeCompare(targetPath) {
  const resolved = path.resolve(targetPath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isSameOrInside(parentDir, candidatePath) {
  const parent = normalizeCompare(parentDir);
  const candidate = normalizeCompare(candidatePath);
  const rel = path.relative(parent, candidate);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function lstatSafe(targetPath) {
  try {
    return fs.lstatSync(targetPath);
  } catch (error) {
    if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return null;
    throw error;
  }
}

function assertNoNullOrEmpty(rawPath, label) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) {
    throw new Error(`${label} no puede estar vacio.`);
  }
  if (rawPath.includes('\0')) {
    throw new Error(`${label} contiene caracteres nulos no validos.`);
  }
}

function isDriveOrUncRoot(resolvedPath) {
  const parsed = path.parse(resolvedPath);
  if (parsed.root === resolvedPath) return true;
  if (/^\\\\[^\\]+\\[^\\]+\\?$/.test(resolvedPath)) return true;
  return false;
}

function assertNoSymlinksInExistingHierarchy(resolvedPath, label) {
  const parsed = path.parse(resolvedPath);
  const tail = resolvedPath.slice(parsed.root.length);
  const segments = tail.split(path.sep).filter(Boolean);
  let cursor = parsed.root;
  for (const segment of segments) {
    cursor = path.join(cursor, segment);
    const st = lstatSafe(cursor);
    if (!st) break;
    if (st.isSymbolicLink()) {
      throw new Error(`${label} atraviesa un enlace simbolico o junction no permitido: ${cursor}`);
    }
  }
}

function resolveRealWithMissingTail(resolvedPath) {
  const missing = [];
  let cursor = resolvedPath;
  while (true) {
    const st = lstatSafe(cursor);
    if (st) {
      if (st.isSymbolicLink()) {
        throw new Error(`La ruta apunta a un enlace simbolico o junction no permitido: ${cursor}`);
      }
      const realBase = fs.realpathSync.native(cursor);
      return path.join(realBase, ...missing);
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) return resolvedPath;
    missing.unshift(path.basename(cursor));
    cursor = parent;
  }
}

function getProtectedDirectories(repoRoot) {
  const envRoots = [
    process.env.SystemRoot,
    process.env.windir,
    process.env.ProgramFiles,
    process.env['ProgramFiles(x86)'],
    process.env.ProgramData,
    'C:\\Windows',
    'C:\\Program Files',
    'C:\\Program Files (x86)',
    'C:\\ProgramData',
  ].filter((v) => typeof v === 'string' && v.trim());

  const exactRoots = [
    os.homedir(),
    os.tmpdir(),
    process.env.USERPROFILE,
    process.env.LOCALAPPDATA,
    process.env.APPDATA,
    process.env.PUBLIC,
  ].filter((v) => typeof v === 'string' && v.trim());

  const storage = resolveStoragePaths();
  const localAppData = process.env.LOCALAPPDATA?.trim() || path.join(os.homedir(), 'AppData', 'Local');
  const roamingAppData = process.env.APPDATA?.trim() || path.join(os.homedir(), 'AppData', 'Roaming');

  const profileRoots = [
    storage.userDataDir,
    storage.dbPath === ':memory:' ? null : path.dirname(storage.dbPath),
    storage.defaultBackupDir,
    path.dirname(storage.runtimeFile),
    path.join(localAppData, 'Chronos'),
    path.join(localAppData, 'Chronos-v2'),
    path.join(roamingAppData, 'Chronos'),
    path.join(roamingAppData, 'Chronos-v2'),
  ].filter((v) => typeof v === 'string' && v.trim());

  return {
    repoRoot: path.resolve(repoRoot),
    systemDirs: [...new Set(envRoots.map((p) => path.resolve(p)))],
    exactProtectedDirs: [...new Set(exactRoots.map((p) => path.resolve(p)))],
    profileDirs: [...new Set(profileRoots.map((p) => path.resolve(p)))],
  };
}

function assertSafeTargetLocation(resolvedTarget, protections, label) {
  if (isDriveOrUncRoot(resolvedTarget)) {
    throw new Error(`${label} no puede apuntar a la raiz de una unidad o recurso compartido: ${resolvedTarget}`);
  }

  assertNoSymlinksInExistingHierarchy(resolvedTarget, label);
  const realCandidate = resolveRealWithMissingTail(resolvedTarget);

  for (const candidate of [resolvedTarget, realCandidate]) {
    if (isDriveOrUncRoot(candidate)) {
      throw new Error(`${label} resuelve a una raiz protegida: ${candidate}`);
    }
    if (isSameOrInside(protections.repoRoot, candidate)) {
      throw new Error(`${label} no puede ubicarse dentro del repositorio Git (${protections.repoRoot}): ${candidate}`);
    }
    if (isSameOrInside(candidate, protections.repoRoot)) {
      throw new Error(`${label} no puede coincidir ni ser ancestro del repositorio (${protections.repoRoot}): ${candidate}`);
    }
    for (const sysDir of protections.systemDirs) {
      if (isSameOrInside(sysDir, candidate) || isSameOrInside(candidate, sysDir)) {
        throw new Error(`${label} apunta a o afecta una ruta protegida del sistema (${sysDir}): ${candidate}`);
      }
    }
    for (const exactDir of protections.exactProtectedDirs) {
      if (normalizeCompare(exactDir) === normalizeCompare(candidate) || isSameOrInside(candidate, exactDir)) {
        throw new Error(`${label} no puede coincidir con una carpeta protegida (${exactDir}) ni contenerla: ${candidate}`);
      }
    }
    for (const profDir of protections.profileDirs) {
      if (isSameOrInside(profDir, candidate) || isSameOrInside(candidate, profDir)) {
        throw new Error(`${label} no puede coincidir, entrar ni contener un perfil de datos de Chronos (${profDir}): ${candidate}`);
      }
    }
  }
  return resolvedTarget;
}

export function validateOutputDir(outDirInput, repoRoot = process.cwd()) {
  assertNoNullOrEmpty(outDirInput, 'La carpeta de salida (--out)');
  const resolved = path.resolve(outDirInput);
  const protections = getProtectedDirectories(repoRoot);
  assertSafeTargetLocation(resolved, protections, 'La carpeta de salida (--out)');

  const existing = lstatSafe(resolved);
  if (existing) {
    throw new Error(
      `El destino ya existe y no se borrara ni sobrescribira automaticamente (${resolved}). Elige un directorio nuevo y exclusivo.`,
    );
  }
  return resolved;
}

export function validateZipPath(zipPathInput, outDir, repoRoot = process.cwd()) {
  assertNoNullOrEmpty(zipPathInput, 'La ruta ZIP de salida (--zip-out)');
  const resolvedZip = path.resolve(zipPathInput);
  const resolvedOut = path.resolve(outDir);
  const protections = getProtectedDirectories(repoRoot);
  assertSafeTargetLocation(resolvedZip, protections, 'La ruta ZIP de salida');

  if (isSameOrInside(resolvedOut, resolvedZip) || isSameOrInside(resolvedZip, resolvedOut)) {
    throw new Error(`El archivo ZIP (${resolvedZip}) no puede ubicarse dentro de la distribucion ni ser su carpeta padre.`);
  }
  const existing = lstatSafe(resolvedZip);
  if (existing) {
    throw new Error(
      `El archivo ZIP ya existe y no se sobrescribira silenciosamente (${resolvedZip}). Elige un nombre nuevo.`,
    );
  }
  return resolvedZip;
}

function inspectPeHeaderX64(filePath) {
  const fd = fs.openSync(filePath, 'r');
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size < 4096) {
      throw new Error(`El ejecutable Node es invalido o demasiado pequeno: ${filePath}`);
    }
    const dos = Buffer.alloc(64);
    if (fs.readSync(fd, dos, 0, 64, 0) < 64) {
      throw new Error(`Cabecera DOS incompleta en ${filePath}`);
    }
    if (dos[0] !== 0x4d || dos[1] !== 0x5a) {
      throw new Error(`El archivo indicado no es un ejecutable PE de Windows (falta firma MZ): ${filePath}`);
    }
    const peOffset = dos.readUInt32LE(0x3c);
    if (peOffset < 0x40 || peOffset + 26 > st.size) {
      throw new Error(`Desplazamiento PE no valido en ${filePath}`);
    }
    const header = Buffer.alloc(26);
    if (fs.readSync(fd, header, 0, 26, peOffset) < 26) {
      throw new Error(`Cabecera PE incompleta en ${filePath}`);
    }
    if (header[0] !== 0x50 || header[1] !== 0x45 || header[2] !== 0x00 || header[3] !== 0x00) {
      throw new Error(`Firma PE\\0\\0 invalida en ${filePath}`);
    }
    const machine = header.readUInt16LE(4);
    if (machine !== 0x8664) {
      throw new Error(`Arquitectura PE incompatible (se requiere Windows x64 0x8664, encontrado 0x${machine.toString(16)}): ${filePath}`);
    }
    const optSize = header.readUInt16LE(20);
    const optMagic = header.readUInt16LE(24);
    if (optSize < 2 || optMagic !== 0x020b) {
      throw new Error(`El binario no es PE32+ (Windows 64-bit) valido: ${filePath}`);
    }
  } finally {
    fs.closeSync(fd);
  }
}

function inspectAuthenticodeAndMetadataWindows(resolvedNodePath) {
  if (process.platform !== 'win32') {
    throw new Error('La verificacion Authenticode de node.exe requiere Windows.');
  }
  const systemRoot = process.env.SystemRoot || 'C:\\Windows';
  const psDefault = path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const psBin = fs.existsSync(psDefault) ? psDefault : 'powershell.exe';
  const script = [
    '$p = $env:CHRONOS_INSPECT_NODE_EXE;',
    '$sig = Get-AuthenticodeSignature -LiteralPath $p;',
    '$vi = (Get-Item -LiteralPath $p).VersionInfo;',
    '[pscustomobject]@{',
    '  Status = [string]$sig.Status;',
    '  Subject = if ($sig.SignerCertificate) { [string]$sig.SignerCertificate.Subject } else { "" };',
    '  Issuer = if ($sig.SignerCertificate) { [string]$sig.SignerCertificate.Issuer } else { "" };',
    '  ProductName = [string]$vi.ProductName;',
    '  FileDescription = [string]$vi.FileDescription;',
    '  CompanyName = [string]$vi.CompanyName;',
    '  FileVersion = [string]$vi.FileVersion;',
    '} | ConvertTo-Json -Compress',
  ].join(' ');

  const psRes = spawnSync(psBin, ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8',
    shell: false,
    timeout: 15_000,
    windowsHide: true,
    env: { ...process.env, CHRONOS_INSPECT_NODE_EXE: resolvedNodePath },
  });
  if (psRes.status !== 0 || !psRes.stdout.trim()) {
    const errDetail = (psRes.stderr || psRes.error?.message || '').trim();
    throw new Error(`No se pudo verificar la firma Authenticode de node.exe (${errDetail || 'sin salida'}).`);
  }
  let info;
  try {
    info = JSON.parse(psRes.stdout.trim());
  } catch {
    throw new Error('Respuesta no valida al inspeccionar Authenticode de node.exe.');
  }
  if (info.Status !== 'Valid') {
    throw new Error(`El binario node.exe no tiene una firma Authenticode valida (Status=${info.Status}). No se ejecutara ni empaquetara.`);
  }
  if (!/\b(?:CN|O)\s*=\s*(?:OpenJS Foundation|Node\.js Foundation)\b/i.test(info.Subject || '')) {
    throw new Error(
      `El firmante de node.exe no corresponde a OpenJS Foundation / Node.js Foundation (${info.Subject || 'sin firmante'}).`,
    );
  }
  if (!/^Node\.js$/i.test((info.ProductName || '').trim()) || !/Node\.js/i.test(info.FileDescription || '')) {
    throw new Error(`Los metadatos VersionInfo no acreditan un binario oficial de Node.js (ProductName=${info.ProductName}).`);
  }
  const fileVerMatch = String(info.FileVersion || '').trim().match(/^(\d+)\.(\d+)\.(\d+)/);
  if (!fileVerMatch || Number(fileVerMatch[1]) < 24) {
    throw new Error(`La version declarada en node.exe (${info.FileVersion || '?'}) es inferior a Node.js 24.`);
  }
  return {
    signatureStatus: info.Status,
    signerSubject: info.Subject,
    fileVersion: `${fileVerMatch[1]}.${fileVerMatch[2]}.${fileVerMatch[3]}`,
  };
}

export function validateNodeLicenseFile(licensePathInput) {
  assertNoNullOrEmpty(licensePathInput, 'La ruta de licencia de Node.js');
  const resolved = path.resolve(licensePathInput);
  assertNoSymlinksInExistingHierarchy(resolved, 'La licencia de Node.js');
  const st = lstatSafe(resolved);
  if (!st || st.isSymbolicLink() || !st.isFile()) {
    throw new Error(`No existe un archivo regular de licencia completa para Node.js en: ${resolved}`);
  }
  if (st.size < 4096) {
    throw new Error(
      `El archivo de licencia de Node.js es demasiado pequeno (${st.size} bytes). Se requiere el texto completo oficial LICENSE (no un enlace ni aviso minimo).`,
    );
  }
  const text = fs.readFileSync(resolved, 'utf8');
  if (
    !text.includes('Permission is hereby granted, free of charge') ||
    !/Node\.js/i.test(text) ||
    !/\bV8\b/.test(text) ||
    !/\bOpenSSL\b/i.test(text) ||
    !/\blibuv\b/i.test(text)
  ) {
    throw new Error(
      `El archivo ${resolved} no contiene el texto completo oficial LICENSE de Node.js (MIT + componentes V8/OpenSSL/libuv).`,
    );
  }
  return resolved;
}

export function inspectAuthorizedNodeExe(nodeExeInput, options = {}) {
  assertNoNullOrEmpty(nodeExeInput, 'La ruta de node.exe (--node-exe)');
  const resolved = path.resolve(nodeExeInput);
  assertNoSymlinksInExistingHierarchy(resolved, 'El binario node.exe');
  const st = lstatSafe(resolved);
  if (!st || st.isSymbolicLink() || !st.isFile()) {
    throw new Error(`No existe un archivo regular node.exe en: ${resolved}`);
  }
  if (path.basename(resolved).toLowerCase() !== 'node.exe') {
    throw new Error(`Para Modalidad B el binario debe llamarse exactamente node.exe: ${resolved}`);
  }

  // Verify binary format, architecture (x64) and Windows Authenticode provenance BEFORE spawning anything
  inspectPeHeaderX64(resolved);
  const authInfo = inspectAuthenticodeAndMetadataWindows(resolved);

  // Locate and validate full Node.js LICENSE text BEFORE spawning or packaging
  const candidates = options.nodeLicense
    ? [path.resolve(options.nodeLicense)]
    : [path.join(path.dirname(resolved), 'LICENSE'), path.join(path.dirname(resolved), 'LICENSE.txt')];
  const foundLicense = candidates.find((candidate) => {
    const lst = lstatSafe(candidate);
    return Boolean(lst && !lst.isSymbolicLink() && lst.isFile());
  });
  if (!foundLicense) {
    throw new Error(
      `Falta el archivo LICENSE completo oficial junto a ${resolved}. La instalacion MSI estandar en Program Files no incluye LICENSE; usa el archivo oficial node-v24.x-win-x64.zip o especifica --node-license <ruta>.`,
    );
  }
  const validatedLicense = validateNodeLicenseFile(foundLicense);

  // Execute isolated runtime capability probe only after authenticity & license passed
  const probe = spawnSync(
    resolved,
    [
      '-p',
      'JSON.stringify({version:process.version,platform:process.platform,arch:process.arch,sqlite:Boolean(process.getBuiltinModule&&process.getBuiltinModule("node:sqlite"))})',
    ],
    { encoding: 'utf8', shell: false, timeout: 10_000, windowsHide: true },
  );
  if (probe.status !== 0 || !probe.stdout.trim()) {
    throw new Error(`El binario Node validado fallo al responder su sonda de runtime: ${resolved}`);
  }
  let runtime;
  try {
    runtime = JSON.parse(probe.stdout.trim());
  } catch {
    throw new Error(`Salida de version inesperada en ${resolved}: ${probe.stdout.trim()}`);
  }
  const verMatch = String(runtime.version || '').match(/^v(\d+)\.(\d+)\.(\d+)/);
  if (!verMatch || Number(verMatch[1]) < 24) {
    throw new Error(`El binario Node para Modalidad B debe ser >=24 (encontrado ${runtime.version}).`);
  }
  if (runtime.platform !== 'win32' || runtime.arch !== 'x64') {
    throw new Error(`El binario Node debe ser win32/x64 (encontrado ${runtime.platform}/${runtime.arch}).`);
  }
  if (!runtime.sqlite) {
    throw new Error(`El binario Node no dispone del modulo nativo node:sqlite: ${resolved}`);
  }
  if (!String(runtime.version).startsWith(`v${authInfo.fileVersion}`)) {
    throw new Error(`Discordancia entre VersionInfo (${authInfo.fileVersion}) y process.version (${runtime.version}).`);
  }

  return {
    nodePath: resolved,
    licensePath: validatedLicense,
    version: runtime.version,
    platform: runtime.platform,
    arch: runtime.arch,
    signatureStatus: authInfo.signatureStatus,
    signerSubject: authInfo.signerSubject,
  };
}

function walkFilesStrict(rootDir, mismatches) {
  const realRoot = fs.realpathSync.native(rootDir);
  const files = [];

  function visit(currentDir) {
    const entries = fs.readdirSync(currentDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name, 'en'));
    for (const entry of entries) {
      const abs = path.join(currentDir, entry.name);
      const rel = path.relative(rootDir, abs).split(path.sep).join('/');
      const st = lstatSafe(abs);
      if (!st) {
        mismatches.push(`Entrada inaccesible durante la inspeccion: ${rel}`);
        continue;
      }
      if (st.isSymbolicLink() || entry.isSymbolicLink()) {
        mismatches.push(`Enlace simbolico o junction no permitido dentro de la distribucion: ${rel}`);
        continue;
      }
      const realAbs = fs.realpathSync.native(abs);
      if (!isSameOrInside(realRoot, realAbs)) {
        mismatches.push(`Ruta fuera del confinamiento de la distribucion: ${rel}`);
        continue;
      }
      if (st.isDirectory()) {
        visit(abs);
      } else if (st.isFile()) {
        files.push({ abs, rel, bytes: st.size });
      } else {
        mismatches.push(`Tipo de entrada no regular no permitido: ${rel}`);
      }
    }
  }

  visit(rootDir);
  return files;
}

function copyTree(srcDir, dstDir) {
  fs.mkdirSync(dstDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const src = path.join(srcDir, entry.name);
    const dst = path.join(dstDir, entry.name);
    if (entry.isSymbolicLink()) {
      throw new Error(`Origen contiene un enlace simbolico no permitido: ${src}`);
    }
    if (entry.isDirectory()) copyTree(src, dst);
    else if (entry.isFile()) fs.copyFileSync(src, dst);
  }
}

function sha256File(filePath) {
  return createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function requireRegularFile(srcPath, label) {
  const st = lstatSafe(srcPath);
  if (!st || st.isSymbolicLink() || !st.isFile()) {
    throw new Error(`Falta archivo obligatorio para el empaquetado (${label}): ${srcPath}`);
  }
  return srcPath;
}

function validateManifestRelPath(relPath) {
  if (typeof relPath !== 'string' || relPath.length === 0) {
    return 'ruta vacia';
  }
  if (/[\u0000-\u001f\\:]/.test(relPath)) {
    return 'caracteres prohibidos (\\\\, : o control)';
  }
  if (relPath.startsWith('/') || relPath.endsWith('/') || relPath.includes('//')) {
    return 'formato relativo POSIX no valido';
  }
  const segments = relPath.split('/');
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..') {
      return `segmento ambiguo o de traversal "${seg}"`;
    }
    if (/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(seg)) {
      return `nombre reservado de Windows "${seg}"`;
    }
  }
  if (relPath.toLowerCase() === 'dist-manifest.json') {
    return 'no puede auto-referenciar dist-manifest.json';
  }
  return null;
}

export function buildWindowsDist(options = {}) {
  const repoRoot = path.resolve(options.repoRoot ?? process.cwd());
  const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
  const distServer = path.join(repoRoot, 'dist-server');
  const distWeb = path.join(repoRoot, 'dist', 'chronos', 'browser');
  const fflateDir = path.join(repoRoot, 'node_modules', 'fflate');
  const angularThirdPartyLicenses = path.join(repoRoot, 'dist', 'chronos', '3rdpartylicenses.txt');

  // 1. Validate ALL destinations and required inputs BEFORE creating any folder on disk
  const outDir = validateOutputDir(options.outDir, repoRoot);
  const wantsZip = Boolean(options.zipPath || options.createZip);
  const zipPath = wantsZip ? validateZipPath(options.zipPath ?? `${outDir}.zip`, outDir, repoRoot) : null;

  requireRegularFile(path.join(distServer, 'server', 'index.js'), 'dist-server/server/index.js');
  requireRegularFile(path.join(distWeb, 'index.html'), 'dist/chronos/browser/index.html');
  requireRegularFile(angularThirdPartyLicenses, 'dist/chronos/3rdpartylicenses.txt');
  requireRegularFile(path.join(fflateDir, 'package.json'), 'node_modules/fflate/package.json');
  requireRegularFile(path.join(fflateDir, 'LICENSE'), 'node_modules/fflate/LICENSE');
  requireRegularFile(path.join(repoRoot, 'LICENSE'), 'LICENSE');
  requireRegularFile(path.join(repoRoot, 'THIRD-PARTY-NOTICES.md'), 'THIRD-PARTY-NOTICES.md');
  requireRegularFile(path.join(repoRoot, 'docs', 'GUIA-PORTATIL.md'), 'docs/GUIA-PORTATIL.md');

  const runtimeScripts = [
    'launch-chronos.mjs',
    'profile.mjs',
    'build-manifest.mjs',
    'recover-chronos.mjs',
    'stop-chronos.mjs',
    'build-dist-windows.mjs',
  ];
  for (const scriptName of runtimeScripts) {
    requireRegularFile(path.join(repoRoot, 'scripts', scriptName), `scripts/${scriptName}`);
  }

  const launchers = ['INICIAR_CHRONOS.cmd', 'VERIFICAR_CHRONOS.cmd', 'CERRAR_CHRONOS.cmd', 'RECUPERAR_CHRONOS.cmd'];
  for (const cmdName of launchers) {
    requireRegularFile(path.join(repoRoot, cmdName), cmdName);
  }

  let modality = 'A-sistema-node24';
  let embeddedNodeVersion = null;
  let verifiedNode = null;
  if (options.nodeExe) {
    verifiedNode = inspectAuthorizedNodeExe(options.nodeExe, { nodeLicense: options.nodeLicense });
    modality = 'B-autocontenida';
    embeddedNodeVersion = verifiedNode.version;
  }

  // 2. Exclusively create the target output directory now that every validation succeeded
  fs.mkdirSync(path.dirname(outDir), { recursive: true });
  fs.mkdirSync(outDir, { recursive: false });

  // 3. Copy minimal runtime payload only (zero devDependencies, src, tests, git, DBs or caches)
  copyTree(distWeb, path.join(outDir, 'dist', 'chronos', 'browser'));
  fs.copyFileSync(angularThirdPartyLicenses, path.join(outDir, 'dist', 'chronos', '3rdpartylicenses.txt'));
  if (fs.existsSync(path.join(repoRoot, 'dist', 'chronos-build.json'))) {
    fs.copyFileSync(path.join(repoRoot, 'dist', 'chronos-build.json'), path.join(outDir, 'dist', 'chronos-build.json'));
  }
  copyTree(distServer, path.join(outDir, 'dist-server'));
  copyTree(fflateDir, path.join(outDir, 'node_modules', 'fflate'));

  const runtimePkg = {
    name: pkg.name,
    version: pkg.version,
    private: true,
    description: pkg.description,
    type: pkg.type,
    license: pkg.license,
    scripts: {
      start: 'node dist-server/server/index.js',
      recover: 'node scripts/recover-chronos.mjs',
      stop: 'node scripts/stop-chronos.mjs',
    },
    dependencies: {
      fflate: pkg.dependencies.fflate,
    },
  };
  fs.writeFileSync(path.join(outDir, 'package.json'), JSON.stringify(runtimePkg, null, 2) + '\n', 'utf8');

  fs.mkdirSync(path.join(outDir, 'scripts'), { recursive: true });
  for (const scriptName of runtimeScripts) {
    fs.copyFileSync(path.join(repoRoot, 'scripts', scriptName), path.join(outDir, 'scripts', scriptName));
  }
  for (const cmdName of launchers) {
    fs.copyFileSync(path.join(repoRoot, cmdName), path.join(outDir, cmdName));
  }
  fs.copyFileSync(path.join(repoRoot, 'LICENSE'), path.join(outDir, 'LICENSE'));
  fs.copyFileSync(path.join(repoRoot, 'THIRD-PARTY-NOTICES.md'), path.join(outDir, 'THIRD-PARTY-NOTICES.md'));
  fs.copyFileSync(path.join(repoRoot, 'docs', 'GUIA-PORTATIL.md'), path.join(outDir, 'GUIA-PORTATIL.md'));

  if (verifiedNode) {
    const dstNode = path.join(outDir, 'runtime', 'node', 'node.exe');
    fs.mkdirSync(path.dirname(dstNode), { recursive: true });
    fs.copyFileSync(verifiedNode.nodePath, dstNode);
    fs.copyFileSync(verifiedNode.licensePath, path.join(outDir, 'runtime', 'node', 'LICENSE'));
  }

  // 4. Build dist-manifest.json with SHA-256 of every file in outDir
  const prepMismatches = [];
  const allFiles = walkFilesStrict(outDir, prepMismatches);
  if (prepMismatches.length > 0) {
    throw new Error(`Error interno de empaquetado: ${prepMismatches.join('; ')}`);
  }
  const filesMeta = allFiles.map(({ abs, rel, bytes }) => ({
    path: rel,
    bytes,
    sha256: sha256File(abs),
  }));
  const totalBytes = filesMeta.reduce((acc, f) => acc + f.bytes, 0);
  const manifest = {
    schema: 'chronos-dist/v1',
    version: pkg.version,
    modality,
    targetArch: 'win32-x64',
    nodeRequirement: '>=24.0.0',
    embeddedNodeVersion,
    generatedAt: new Date().toISOString(),
    fileCount: filesMeta.length,
    totalBytes,
    files: filesMeta,
  };
  fs.writeFileSync(path.join(outDir, 'dist-manifest.json'), JSON.stringify(manifest, null, 2) + '\n', {
    encoding: 'utf8',
    flag: 'wx',
  });

  let zipBytes = null;
  if (zipPath) {
    const zipEntries = {};
    const zipFiles = walkFilesStrict(outDir, prepMismatches);
    for (const { abs, rel } of zipFiles) {
      zipEntries[rel] = new Uint8Array(fs.readFileSync(abs));
    }
    const zipped = zipSync(zipEntries, { level: 6 });
    fs.mkdirSync(path.dirname(zipPath), { recursive: true });
    fs.writeFileSync(zipPath, zipped, { flag: 'wx' });
    zipBytes = zipped.byteLength;
  }

  return {
    outDir,
    zipPath,
    zipBytes,
    modality,
    version: pkg.version,
    embeddedNodeVersion,
    fileCount: filesMeta.length,
    totalBytes,
  };
}

export function verifyWindowsDist(distDir) {
  assertNoNullOrEmpty(distDir, 'La ruta de distribucion (--verify)');
  const dir = path.resolve(distDir);
  const dirStat = lstatSafe(dir);
  if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw new Error(`La ruta indicada no es un directorio real de distribucion: ${dir}`);
  }
  const realDir = fs.realpathSync.native(dir);

  const manifestPath = path.join(dir, 'dist-manifest.json');
  const manifestStat = lstatSafe(manifestPath);
  if (!manifestStat || manifestStat.isSymbolicLink() || !manifestStat.isFile()) {
    throw new Error(`No existe un archivo regular dist-manifest.json en ${dir}`);
  }
  if (!isSameOrInside(realDir, fs.realpathSync.native(manifestPath))) {
    throw new Error(`dist-manifest.json escapa de la carpeta de distribucion: ${dir}`);
  }

  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch {
    return {
      ok: false,
      version: null,
      modality: null,
      fileCount: 0,
      totalBytes: 0,
      integrityScope: INTEGRITY_NOTICE,
      mismatches: ['dist-manifest.json no es un JSON valido'],
    };
  }

  const mismatches = [];
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    return {
      ok: false,
      version: null,
      modality: null,
      fileCount: 0,
      totalBytes: 0,
      integrityScope: INTEGRITY_NOTICE,
      mismatches: ['Esquema invalido: dist-manifest.json debe ser un objeto JSON'],
    };
  }
  if (manifest.schema !== 'chronos-dist/v1') {
    mismatches.push(`Esquema de manifiesto no soportado: ${String(manifest.schema)}`);
  }
  if (typeof manifest.version !== 'string' || !manifest.version.trim()) {
    mismatches.push('Campo version ausente o no valido en dist-manifest.json');
  }
  if (manifest.modality !== 'A-sistema-node24' && manifest.modality !== 'B-autocontenida') {
    mismatches.push(`Modalidad no valida en dist-manifest.json: ${String(manifest.modality)}`);
  }
  if (manifest.targetArch !== 'win32-x64') {
    mismatches.push(`targetArch no valido en dist-manifest.json: ${String(manifest.targetArch)}`);
  }
  if (!Array.isArray(manifest.files) || manifest.files.length === 0) {
    mismatches.push('Lista files ausente o vacia en dist-manifest.json');
    return {
      ok: false,
      version: manifest.version ?? null,
      modality: manifest.modality ?? null,
      fileCount: Number(manifest.fileCount ?? 0),
      totalBytes: Number(manifest.totalBytes ?? 0),
      integrityScope: INTEGRITY_NOTICE,
      mismatches,
    };
  }
  if (!Number.isSafeInteger(manifest.fileCount) || manifest.fileCount !== manifest.files.length) {
    mismatches.push(`fileCount (${String(manifest.fileCount)}) no coincide con files.length (${manifest.files.length})`);
  }

  const expectedByLower = new Map();
  let summedBytes = 0;

  for (let idx = 0; idx < manifest.files.length; idx++) {
    const item = manifest.files[idx];
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      mismatches.push(`Entrada #${idx} invalida en files`);
      continue;
    }
    const pathErr = validateManifestRelPath(item.path);
    if (pathErr) {
      mismatches.push(`Ruta invalida en files[${idx}] (${String(item.path)}): ${pathErr}`);
      continue;
    }
    const lowerKey = item.path.toLowerCase();
    if (expectedByLower.has(lowerKey)) {
      mismatches.push(`Ruta duplicada en manifiesto: ${item.path}`);
      continue;
    }
    if (!Number.isSafeInteger(item.bytes) || item.bytes < 0) {
      mismatches.push(`Tamano invalido en manifiesto para ${item.path}: ${String(item.bytes)}`);
      continue;
    }
    if (typeof item.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(item.sha256)) {
      mismatches.push(`Hash SHA-256 malformado en manifiesto para ${item.path}`);
      continue;
    }
    summedBytes += item.bytes;
    expectedByLower.set(lowerKey, item);

    // Inspect each path segment under dir to block symlinks/junctions and external targets
    const segments = item.path.split('/');
    let cursor = dir;
    let escaped = false;
    for (let s = 0; s < segments.length; s++) {
      cursor = path.join(cursor, segments[s]);
      const st = lstatSafe(cursor);
      if (!st) {
        mismatches.push(`Falta archivo: ${item.path}`);
        escaped = true;
        break;
      }
      if (st.isSymbolicLink()) {
        mismatches.push(`Enlace simbolico o junction prohibido en ruta: ${item.path}`);
        escaped = true;
        break;
      }
      const isLast = s === segments.length - 1;
      if (!isLast && !st.isDirectory()) {
        mismatches.push(`Segmento intermedio no es directorio para ${item.path}`);
        escaped = true;
        break;
      }
      if (isLast && !st.isFile()) {
        mismatches.push(`El destino declarado no es un archivo regular: ${item.path}`);
        escaped = true;
        break;
      }
    }
    if (escaped) continue;

    const realAbs = fs.realpathSync.native(cursor);
    if (!isSameOrInside(realDir, realAbs)) {
      mismatches.push(`Archivo fuera de la carpeta de distribucion: ${item.path}`);
      continue;
    }
    const stat = fs.statSync(cursor);
    const sha = sha256File(cursor);
    if (stat.size !== item.bytes || sha !== item.sha256) {
      mismatches.push(`Hash o tamaño alterado: ${item.path}`);
    }
  }

  if (!Number.isSafeInteger(manifest.totalBytes) || manifest.totalBytes !== summedBytes) {
    mismatches.push(`totalBytes (${String(manifest.totalBytes)}) no coincide con la suma real declarada (${summedBytes})`);
  }

  if (manifest.modality === 'B-autocontenida') {
    if (!expectedByLower.has('runtime/node/node.exe')) {
      mismatches.push('Modalidad B incompleta: falta runtime/node/node.exe en el manifiesto');
    }
    if (!expectedByLower.has('runtime/node/license')) {
      mismatches.push('Modalidad B incompleta: falta runtime/node/LICENSE en el manifiesto');
    }
    if (expectedByLower.has('runtime/node/node-license-notice.txt')) {
      mismatches.push('Aviso insuficiente detectado (runtime/node/NODE-LICENSE-NOTICE.txt en lugar de LICENSE completo)');
    }
  }

  const realDiskFiles = walkFilesStrict(dir, mismatches);
  for (const { rel } of realDiskFiles) {
    if (rel.toLowerCase() === 'dist-manifest.json') continue;
    if (!expectedByLower.has(rel.toLowerCase())) {
      mismatches.push(`Archivo no declarado en el manifiesto: ${rel}`);
    }
  }

  return {
    ok: mismatches.length === 0,
    version: manifest.version,
    modality: manifest.modality,
    fileCount: manifest.fileCount,
    totalBytes: manifest.totalBytes,
    integrityScope: INTEGRITY_NOTICE,
    mismatches,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const argv = process.argv.slice(2);
  const flag = (name) => {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  try {
    const verifyTarget = flag('--verify');
    if (verifyTarget) {
      const res = verifyWindowsDist(verifyTarget);
      if (!res.ok) {
        console.error('[Chronos Dist] Verificacion fallida:', res.mismatches.join('; '));
        process.exit(1);
      }
      console.log(
        `[Chronos Dist] Integridad verificada respecto a dist-manifest.json (${res.modality} · v${res.version} · ${res.fileCount} archivos · ${(res.totalBytes / 1024 / 1024).toFixed(2)} MiB).`,
      );
      console.log(`[Chronos Dist] Aviso: ${res.integrityScope}`);
    } else {
      const outDir = flag('--out');
      const nodeExe = flag('--node-exe');
      const nodeLicense = flag('--node-license');
      const zipPath = flag('--zip-out');
      const createZip = argv.includes('--zip') || Boolean(zipPath);
      const res = buildWindowsDist({ outDir, nodeExe, nodeLicense, zipPath, createZip });
      console.log(JSON.stringify(res, null, 2));
    }
  } catch (error) {
    console.error('[Chronos Dist] ERROR:', error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
