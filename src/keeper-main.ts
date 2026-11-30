// The keeper process (see src/mobile/keeper.ts for what it is for). launchd runs
// it from the LaunchAgent src/mobile/wake.ts writes, as dist/keeper.js under
// Loom's own binary with ELECTRON_RUN_AS_NODE=1:
//
//   keeper.js --home <LOOM_HOME> --app <Loom.app>
//
// KeepAlive restarts it if it exits; turning the setting off boots it out.
import { KEEPER_PORT, realKeeperDeps, startKeeper } from './mobile/keeper.ts';

function arg(name: string): string {
  const i = process.argv.indexOf('--' + name);
  return i > 0 ? (process.argv[i + 1] ?? '') : '';
}

const home = arg('home');
const app = arg('app') || null;
if (!home) {
  console.error('usage: keeper.js --home <dir> [--app <Loom.app>]');
  process.exit(2);
}

const deps = realKeeperDeps({ home, app, port: KEEPER_PORT });
process.on('SIGTERM', () => process.exit(0));
process.on('SIGINT', () => process.exit(0));
process.on('SIGHUP', () => {});

startKeeper(deps).then(
  () => deps.log(`listening on 127.0.0.1:${KEEPER_PORT}`),
  (e: Error) => {
    // Port taken (another keeper, or something else): exit and let launchd's throttle retry.
    deps.log(`could not listen on 127.0.0.1:${KEEPER_PORT}: ${e.message}`);
    process.exit(1);
  },
);
