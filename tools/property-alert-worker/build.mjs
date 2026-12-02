import {build} from 'esbuild';

const names = ['crypto', 'dns', 'events', 'fs', 'net', 'path', 'stream',
  'string_decoder', 'tls', 'util'];
const banner = names.map((name, index) => `import builtin${index} from 'node:${name}';`).join('\n') +
  `\nconst builtins={${names.map((name, index) => JSON.stringify(name) + `:builtin${index}`).join(',')}};` +
  "\nconst require=name=>{if(Object.hasOwn(builtins,name))return builtins[name];throw Error('Unsupported module');};";

await build({
  bundle: true, platform: 'node', format: 'esm', conditions: ['workerd'],
  external: ['pg-native', 'cloudflare:sockets'], banner: {js: banner},
  entryPoints: ['worker.mjs'], outfile: 'bundle.mjs', logLevel: 'info',
});
