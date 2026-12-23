import { join } from 'node:path';
import vm from 'node:vm';
import * as source from '../../src/client.ts';
import { isRecord } from '../../src/util/record.ts';
import { present } from './present.ts';

/**
 * The package root as a browser gets it: built for the browser with its dependencies, evaluated in a
 * context that has a browser's globals and nothing of Node — no `process`, no `require`, no
 * `SharedArrayBuffer` (a page without cross-origin isolation). A browser consumer of the schemas
 * failed to start on 0.96.1, whose root loaded the socket transport and the machine's paths.
 */
export async function clientInBrowser(): Promise<typeof source> {
  const out = await Bun.build({
    entrypoints: [join(import.meta.dir, '..', '..', 'src', 'client.ts')],
    target: 'browser',
    format: 'esm',
  });
  if (!out.success) throw new Error(out.logs.map(String).join('\n'));
  const code = await present(out.outputs[0], 'the browser build').text();
  const block = present(/export\s*\{([^}]*)\};?\s*$/.exec(code), 'an export list');
  const names = present(block[1], 'the exported names')
    .split(',')
    .map((name) => name.trim())
    .filter(Boolean)
    .map((name) => {
      const [local, exported] = name.split(/\s+as\s+/);
      return `${JSON.stringify(exported ?? local)}: ${local}`;
    });
  const context = vm.createContext({
    console,
    URL,
    URLSearchParams,
    TextEncoder,
    TextDecoder,
    AbortController,
    AbortSignal,
    Headers,
    Request,
    Response,
    ReadableStream,
    setTimeout,
    clearTimeout,
    queueMicrotask,
    structuredClone,
    crypto: globalThis.crypto,
  });
  vm.runInContext(
    `${code.slice(0, block.index)}globalThis.__exports = {${names.join(', ')}};`,
    context,
  );
  const built: unknown = context.__exports;
  if (!isWholeClient(built)) throw new Error('the browser build lost an export');
  return built;
}

function isWholeClient(built: unknown): built is typeof source {
  return isRecord(built) && Object.keys(source).every((name) => name in built);
}
