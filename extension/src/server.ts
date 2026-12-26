// Starting a depphunter server for a folder, and reading back where it is listening.
//
// Three of the arguments are not optional and are not the user's to change:
//
//   --no-open       the extension opens the map, in the tab the user asked for
//   --addr 127.0.0.1:0   the operating system picks a free port; nothing is guessed
//   --embed         without it the page refuses to be shown in a frame at all
//
// depphunter.allowHost is the one setting that touches them: for an editor served
// from elsewhere it passes --allow-host in place of --addr, which names the editor's
// origin as one more --embed and listens on 0.0.0.0:0.
//
// That last one is what makes this work. The built-in browser is a webview, and a
// page inside a webview is framed by an origin belonging to the editor, so depphunter
// has to be told that that origin may frame it - and, because a cookie set by the map
// would be a third-party cookie there and would not come back, it keeps the session
// token in the address instead. The address it prints is therefore the only place
// that token appears, which is why it is read from the server's own output rather
// than put together from the port.

import * as fs from 'node:fs';
import { ChildProcess, spawn } from 'node:child_process';
import * as vscode from 'vscode';

import { binaryFor, notFound } from './binary';
import { editorTemplate } from './launcher';

// The origins the map may be framed by.
//
// frame-ancestors is checked against every frame above the page, not just the one
// holding it, and the built-in browser is three deep: the editor's window frames the
// webview, the webview frames the extension's page, and that page frames the map. So
// naming the webview alone leaves the window above it violating the policy, and the
// browser refuses the page before it loads - an empty tab, with the reason only in
// the webview's own developer tools.
//
//   vscode-webview:          the webview, which is given an origin of its own for
//                            every session (vscode-webview://<uuid>), so there is
//                            no exact name to give
//   vscode-file:             the editor's window, which is served from
//                            vscode-file://vscode-app in the desktop editor
//   https://*.vscode-cdn.net the webview in the browser build
//
// The browser build's window is whatever page the editor is being served from, which
// cannot be known from here - one of the two reasons the browser build needs
// depphunter.allowHost (the other is that the server otherwise answers to loopback
// only). Another editor with another scheme can be added with --embed through
// depphunter.args, which are passed after these.
// Implements: REQ-EXT-022
const FRAME_ORIGINS = ['vscode-webview:', 'vscode-file:', 'https://*.vscode-cdn.net'];

// Implements: REQ-EXT-023
const READY = /\bserving at (\S+)/;

// A line of the server's log that warns: the root is a home directory, or a budget
// of the analysis left part of the tree off the map (--max-files and the others).
// Implements: REQ-EXT-039
const WARNING = /\bwarning: (.+)$/;
// Of the warnings the server logs once it is serving, the one the user should hear
// of: a --watch re-analysis that stopped short was not put on the map, which keeps
// showing an older analysis. The others repeat what the banner on the map says.
const LATER = /\bwarning: (map not updated: .+)$/;

export interface Running {
  readonly url: string;
  readonly child: ChildProcess;
  /** What the server warned of before it was serving, one sentence each. */
  readonly warnings: readonly string[];
}

export class StartError extends Error {
  constructor(message: string, readonly notFound = false) {
    super(message);
  }
}

/**
 * Starts a server for root and resolves once it says where it is listening. home is
 * the extension's own directory, where a released build keeps the binary it ships.
 * The promise rejects if the binary is missing, if the server exits first, or if
 * token is canceled; in every one of those cases nothing is left running.
 * Implements: REQ-EXT-017, REQ-EXT-019, REQ-EXT-023
 */
export function start(
  root: string, home: string | undefined, log: vscode.OutputChannel, token: vscode.CancellationToken,
  later?: (warning: string) => void,
): Promise<Running> {
  const config = vscode.workspace.getConfiguration('depphunter', vscode.Uri.file(root));
  const bin = binaryFor(config.get<string>('path'), home);
  const args = argv(config, root);

  // spawn reports a missing working directory as ENOENT too, which would read as a
  // missing binary and send the user off to download one they already have.
  if (!fs.existsSync(root)) {
    return Promise.reject(new StartError(`${root} does not exist.`));
  }
  log.appendLine(`> ${bin} ${args.join(' ')}`);
  const child = spawn(bin, args, { cwd: root });

  return new Promise<Running>((resolve, reject) => {
    let settled = false;
    const stop = (callback: () => void) => {
      if (settled) return;
      settled = true;
      subscription.dispose();
      callback();
    };

    const subscription = token.onCancellationRequested(() => stop(() => {
      child.kill();
      reject(new vscode.CancellationError());
    }));

    // The server logs a line at a time; only whole lines are looked at, so a line
    // split across two reads is not missed and half a line is not matched twice.
    let pending = '';
    const warnings: string[] = [];
    const read = (chunk: Buffer) => {
      const text = chunk.toString();
      log.append(text);
      pending += text;
      const lines = pending.split('\n');
      pending = lines.pop() ?? '';
      if (settled) {
        // Implements: REQ-EXT-039
        for (const line of lines) {
          const found = LATER.exec(line.trimEnd());
          if (found) later?.(found[1]);
        }
        if (pending.length > 8192) pending = '';
        return;
      }
      for (const line of lines) {
        const found = READY.exec(line);
        if (found) {
          stop(() => resolve({ url: found[1], child, warnings }));
          return;
        }
        const warned = WARNING.exec(line.trimEnd());
        if (warned) warnings.push(warned[1]);
      }
      if (pending.length > 8192) pending = ''; // not a line; nothing to wait for
    };
    child.stdout?.on('data', read);
    child.stderr?.on('data', read);

    child.on('error', (err: NodeJS.ErrnoException) => stop(() => reject(
      err.code === 'ENOENT'
        ? new StartError(notFound(config.get<string>('path'), home), true)
        : new StartError(`${bin} could not be started: ${err.message}`))));

    child.on('exit', (code, signal) => stop(() => reject(new StartError(
      `${bin} stopped before it was serving (${signal ?? `exit code ${code}`}).`))));
  });
}

/**
 * The command line for a server of root. A setting only turns into a flag when it
 * asks for something other than what depphunter would do anyway, so that a folder's
 * .depphunter.yaml, which flags override, still has its say over everything the
 * user has not set here: an enum left at "default", a number left empty, a switch
 * left where depphunter's own default puts it.
 *
 * The settings that decide how the map looks are the exception, and go as seeds
 * (--ui-default) rather than as flags - see below for why.
 * Implements: REQ-EXT-022, REQ-EXT-024, REQ-EXT-038
 */
export function argv(config: vscode.WorkspaceConfiguration, root: string): string[] {
  const allowHost = (config.get<string[]>('allowHost') ?? []).map(v => v.trim()).filter(v => v);
  // --allow-host binds every interface only where --addr is not given.
  const args = allowHost.length ? ['--no-open'] : ['--no-open', '--addr', '127.0.0.1:0'];
  for (const origin of FRAME_ORIGINS) args.push('--embed', origin);
  for (const origin of allowHost) args.push('--allow-host', origin);

  const text = (key: string, flag: string) => {
    const v = (config.get<string>(key) ?? '').trim();
    if (v && v !== 'default') args.push(flag, v);
  };
  const number = (key: string, flag: string) => {
    const v = config.get<number | null>(key);
    if (typeof v === 'number' && Number.isFinite(v)) args.push(flag, String(Math.trunc(v)));
  };
  const list = (key: string, flag: string) => {
    for (const v of config.get<string[]>(key) ?? []) if (v.trim()) args.push(flag, v);
  };
  // depphunter's switches only go one way each: --watch and the like turn something
  // on that is off by default, --no-cache and the like turn off something that is on.
  const on = (key: string, flag: string) => { if (config.get<boolean>(key) === true) args.push(flag); };
  const off = (key: string, flag: string) => { if (config.get<boolean>(key) === false) args.push(flag); };

  text('config', '--config');
  on('watch', '--watch');

  list('exclude', '--exclude');
  list('private', '--private');
  list('trustIndexes', '--trust-index');
  number('maxFileSize', '--max-file-size');
  number('resolveDepth', '--resolve-depth');
  on('online', '--online');
  // Implements: REQ-EXT-017
  on('explain', '--explain');
  off('cache', '--no-cache');
  off('history', '--no-history');
  number('historyCommits', '--history-commits');

  // The view settings are seeds, not overrides: --ui-default sits under every config
  // file, so a repository that has saved a view of its own keeps it. These are the
  // settings the map can change and write back itself (its Save button writes the
  // project file's ui: section), and a flag here would beat that file for good -
  // leaving Save quietly doing nothing for whatever happens to be set in the editor.
  // Implements: REQ-EXT-018
  const seed = (key: string, name: string) => {
    const v = (config.get<string>(key) ?? '').trim();
    if (v && v !== 'default') args.push('--ui-default', `${name}=${v}`);
  };
  seed('style', 'style');
  seed('glow', 'glow');
  seed('theme', 'theme');
  seed('colorBy', 'color_by');
  seed('heightScale', 'height_scale');
  const depth = config.get<number | null>('expandDepth');
  if (typeof depth === 'number' && Number.isFinite(depth)) {
    args.push('--ui-default', `expand_depth=${Math.trunc(depth)}`);
  }
  if (config.get<boolean>('showStd') === true) args.push('--ui-default', 'show_std=true');

  list('findings', '--findings');
  off('vulns', '--no-vulns');
  // Implements: REQ-MD-016
  off('links', '--no-links');

  on('lsp', '--lsp');
  text('lspTimeout', '--lsp-timeout');

  const template = editorTemplate(config);
  if (template) args.push('--editor', template);

  args.push(...(config.get<string[]>('args') ?? []));
  args.push(root);
  return args;
}
