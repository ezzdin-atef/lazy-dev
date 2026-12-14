import { runProcess } from './process.js';

/** Copy text to the system clipboard using the OS tool. Returns false when no tool is available. */
export async function copyToClipboard(text: string): Promise<boolean> {
  const candidates: Array<[string, string[]]> =
    process.platform === 'win32'
      ? [
          ['powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '$input | Set-Clipboard']],
          ['clip.exe', []],
        ]
      : process.platform === 'darwin'
        ? [['pbcopy', []]]
        : [
            ['wl-copy', []],
            ['xclip', ['-selection', 'clipboard']],
            ['xsel', ['--clipboard', '--input']],
          ];
  for (const [cmd, args] of candidates) {
    try {
      const res = await runProcess(cmd, args, { input: text, timeoutMs: 5000 });
      if (res.code === 0) return true;
    } catch {
      /* try next */
    }
  }
  return false;
}
