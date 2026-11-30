import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

function run(script, args = []) {
	const path = fileURLToPath(new URL(script, import.meta.url));
	const result = spawnSync(process.execPath, [path, ...args], { stdio: 'inherit' });
	if (result.error || result.signal) {
		console.error(`${script}: ${result.error?.message ?? result.signal}`);
		return 2;
	}
	return result.status;
}

function verify() {
	const status = run('verify-combined.mjs', ['--classify']);
	return status === 0 || status === 3 ? status : 2;
}

function main(args) {
	const targetBound = args.length === 2 && args[0] === '--repair-target' && /^[a-f0-9]{64}$/.test(args[1]);
	if (!targetBound && (args.length !== 1 || !['--check', '--repair'].includes(args[0]))) {
		console.error('Usage: node scripts/mainline-build.mjs --check | --repair | --repair-target SHA256');
		return 2;
	}
	const initialStatus = verify();
	if (targetBound && initialStatus !== 3) return 2;
	if (args[0] === '--check' || initialStatus !== 3) return initialStatus;

	const buildStatus = run('build-combined.mjs', targetBound ? args : []);
	const finalStatus = verify();
	return buildStatus === 0 ? finalStatus : 2;
}

process.exitCode = main(process.argv.slice(2));
