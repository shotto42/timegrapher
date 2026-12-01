import { execFile } from 'node:child_process';
import { chmod, copyFile, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const project = fileURLToPath(new URL('.', import.meta.url));
const server = join(project, 'server.mjs');
const icon = name => join(project, 'launch-icons', `timegrapher.${name}`);

async function windowsShortcut() {
  await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `
    $ErrorActionPreference = 'Stop'
    $project = $env:TIMEGRAPHER_LAUNCHER_PROJECT
    $shell = New-Object -ComObject WScript.Shell
    $shortcut = $shell.CreateShortcut((Join-Path $project 'Timegrapher.lnk'))
    $shortcut.TargetPath = Join-Path $project 'Start Timegrapher.cmd'
    $shortcut.WorkingDirectory = $project
    $shortcut.IconLocation = (Join-Path $project 'launch-icons/timegrapher.ico') + ',0'
    $shortcut.Description = 'Start Timegrapher'
    $shortcut.Save()
  `], { windowsHide: true, env: { ...process.env, TIMEGRAPHER_LAUNCHER_PROJECT: project } });
  return 'Timegrapher.lnk';
}

function shellArgument(value) {
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

async function macLauncher() {
  const name = 'Timegrapher.app';
  const contents = join(project, name, 'Contents');
  const resources = join(contents, 'Resources');
  const binaries = join(contents, 'MacOS');
  const executable = join(binaries, 'Timegrapher');
  const command = join(resources, 'Start Timegrapher.command');
  await Promise.all([mkdir(resources, { recursive: true }), mkdir(binaries, { recursive: true })]);
  await Promise.all([
    writeFile(join(contents, 'Info.plist'), `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleIdentifier</key><string>local.timegrapher.launcher</string>
  <key>CFBundleName</key><string>Timegrapher</string>
  <key>CFBundleDisplayName</key><string>Timegrapher</string>
  <key>CFBundleExecutable</key><string>Timegrapher</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleIconFile</key><string>timegrapher.icns</string>
  <key>CFBundleVersion</key><string>1</string>
  <key>LSUIElement</key><true/>
</dict>
</plist>
`),
    copyFile(icon('icns'), join(resources, 'timegrapher.icns')),
    writeFile(executable, `#!/bin/sh
contents=$(CDPATH= cd "$(dirname "$0")/.." && pwd) || exit 1
exec /usr/bin/open -a Terminal "$contents/Resources/Start Timegrapher.command"
`),
    writeFile(command, `#!/bin/sh\nexec ${shellArgument(process.execPath)} ${shellArgument(server)} --open\n`),
  ]);
  await Promise.all([chmod(executable, 0o755), chmod(command, 0o755)]);
  return name;
}

function desktopString(value) {
  return value.replaceAll('\\', '\\\\').replaceAll('\n', '\\n').replaceAll('\r', '\\r').replaceAll('\t', '\\t');
}

function desktopArgument(value) {
  const escaped = value.replace(/["\\`$]/g, character => '\\' + character).replaceAll('%', '%%');
  return desktopString(`"${escaped}"`);
}

async function linuxLauncher() {
  const name = 'Timegrapher.desktop';
  const file = join(project, name);
  await writeFile(file, `[Desktop Entry]
Type=Application
Name=Timegrapher
Comment=Measure mechanical watch timing
Exec=${desktopArgument(process.execPath)} ${desktopArgument(server)} --open
Icon=${desktopString(join(project, 'app', 'timegrapher.png'))}
Terminal=true
Categories=Utility;
`);
  await chmod(file, 0o755);
  return name;
}

const create = { win32: windowsShortcut, darwin: macLauncher, linux: linuxLauncher }[process.platform];
if (!create) {
  console.error('A desktop launcher is available on Windows, macOS, and Linux. Run npm start to open Timegrapher.');
  process.exitCode = 1;
} else {
  try {
    console.log(`Created ${join(project, await create())}`);
  } catch (error) {
    console.error(`Could not create the Timegrapher launcher. ${error.message}`);
    process.exitCode = 1;
  }
}
