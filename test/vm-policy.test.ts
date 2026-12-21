/**
 * Rules for anything that runs on the VM (see "Rules for anything that runs on the VM" in
 * infra/README.md). Each one is here because breaking it once took the bot down:
 * - a container with a Docker restart policy came back at boot before cloud-init wrote its files,
 *   Docker created empty folders in their place, cloud-init stopped, and nothing started;
 * - the bot waited for a slow service at boot;
 * - a new service's memory wasn't reserved, so it starved (or squeezed) the bot.
 * CI runs this with the other tests, so a new feature can't bring those problems back.
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

const VM = 'infra/vm';
const read = (path: string): string => readFileSync(path, 'utf8');
const scripts = readdirSync(VM).filter((f) => f.endsWith('.sh'));
const cloudInit = read(join(VM, 'cloud-init.yaml.tftpl'));
const computeTf = read('infra/terraform/compute.tf');

/** e2-small's usable memory (MemTotal on the VM) and the smallest limit run-bot.sh gives the bot. */
const E2_SMALL_MB = 1973;
const BOT_MIN_MB = 600;

/** A script's commands: comments dropped, `\` continuations joined, arrays like "${common_args[@]}" expanded. */
function commands(script: string): string[] {
  const text = script
    .split('\n')
    .map((line) => line.replace(/(^|\s)#.*$/, ''))
    .join('\n')
    .replace(/\\\n/g, ' ');
  const arrays = new Map<string, string>();
  for (const match of text.matchAll(/^\s*(\w+)=\(([^)]*)\)/gm)) {
    arrays.set(match[1] ?? '', (match[2] ?? '').replace(/\s+/g, ' '));
  }
  return text
    .split('\n')
    .map((line) => line.replace(/"\$\{(\w+)\[@\]\}"/g, (all, name: string) => arrays.get(name) ?? all).trim())
    .filter(Boolean);
}

const dockerRuns = scripts.flatMap((file) =>
  commands(read(join(VM, file)))
    .filter((command) => /\bdocker run\b/.test(command))
    .map((command) => ({ file, name: /--name (\S+)/.exec(command)?.[1] ?? '?', command })),
);

/** The `- …` lines of cloud-init's runcmd, template directives (%{ … }) left out. */
const runcmd = (cloudInit.split(/^runcmd:\s*$/m)[1] ?? '')
  .split('\n')
  .map((line) => line.trim())
  .filter((line) => line.startsWith('- '))
  .map((line) => line.slice(2));

test('VM: there are containers to check (the parser still finds them)', () => {
  assert.ok(dockerRuns.length >= 5, `found ${dockerRuns.length} docker run commands`);
  assert.ok(runcmd.length >= 3, `found ${runcmd.length} runcmd lines`);
});

test('VM: no Docker restart policies; systemd alone starts and restarts containers', () => {
  for (const file of scripts) {
    for (const command of commands(read(join(VM, file)))) {
      assert.doesNotMatch(command, /--restart\b/, `${file}: "${command.slice(0, 80)}…" sets a Docker restart policy`);
    }
  }
});

test('VM: every container is --rm (nothing is left to come back at boot) and memory-capped', () => {
  for (const { file, name, command } of dockerRuns) {
    assert.match(command, /(^|\s)--rm(\s|$)/, `${file}: container ${name} must use --rm`);
    assert.match(command, /--memory[ =]/, `${file}: container ${name} needs a --memory cap`);
  }
});

/** Resolves ${VAR} from the script's own (and common.sh's) simple assignments, e.g. CONFIG_DIR=/etc/wfb/x. */
function resolver(file: string): (text: string) => string {
  const vars = new Map<string, string>();
  for (const source of [read(join(VM, 'common.sh')), read(join(VM, file))]) {
    for (const m of source.matchAll(/^\s*(?:readonly\s+|export\s+)?(\w+)="?([^"\s;]+)"?\s*$/gm)) {
      vars.set(m[1] ?? '', m[2] ?? '');
    }
  }
  return (text) => {
    let out = text;
    for (let i = 0; i < 5; i++) out = out.replace(/\$\{(\w+)\}/g, (all, name: string) => vars.get(name) ?? all);
    return out;
  };
}

test('VM: containers never mount files cloud-init writes (/etc/wfb), only copies or state', () => {
  for (const { file, name, command } of dockerRuns) {
    const resolve = resolver(file);
    for (const mount of command.matchAll(/(?:^|\s)-v\s+"?([^:"\s]+)/g)) {
      const source = resolve(mount[1] ?? '');
      assert.doesNotMatch(source, /^\/etc\//, `${file}: container ${name} mounts ${source}`);
    }
  }
});

test('VM boot: the bot starts first, and every other unit starts without blocking it', () => {
  const starts = runcmd.filter((line) => /systemctl\b.*\b(start|restart)\b|enable --now/.test(line));
  assert.equal(starts[0], 'systemctl start whatsapp-bot.service', 'the first unit started at boot must be the bot');
  for (const line of starts.slice(1)) {
    assert.match(line, /systemctl start --no-block /, `"${line}" must use "systemctl start --no-block"`);
  }
  assert.ok(!runcmd.some((line) => /enable --now/.test(line)), 'use "enable" + "start --no-block", not "enable --now"');
});

test('VM boot: every unit runcmd enables or starts is written by cloud-init', () => {
  const units = new Set(runcmd.flatMap((line) => [...line.matchAll(/[\w@-]+\.(?:service|timer)/g)].map((m) => m[0])));
  assert.ok(units.size >= 3);
  for (const unit of units) {
    assert.ok(cloudInit.includes(`path: /etc/systemd/system/${unit}`), `${unit} is started but never written`);
  }
});

test('VM: every script in infra/vm and every monitoring config file actually reaches the VM', () => {
  const shipped = /vm_files\s*=\s*\{\s*for f in \[([^\]]*)\]/.exec(computeTf)?.[1] ?? '';
  for (const file of scripts)
    assert.ok(shipped.includes(`"${file}"`), `${file} is missing from vm_files in compute.tf`);
  const monitoring = /monitoring_files\s*=\s*\{\s*for f in \[([^\]]*)\]/.exec(computeTf)?.[1] ?? '';
  const listed = [...monitoring.matchAll(/"([^"]+)"/g)].map((m) => m[1] ?? '');
  assert.ok(listed.length >= 5);
  for (const file of listed) {
    assert.ok(
      existsSync(join('deploy/docker/monitoring', file)),
      `monitoring_files lists ${file}, which doesn't exist`,
    );
  }
});

test('VM memory: the monitoring stack fits in what run-bot.sh reserves, and the bot keeps enough on e2-small', () => {
  const monitoring = dockerRuns.filter((run) => run.file === 'run-monitoring.sh');
  const capped = monitoring.map(({ name, command }) => {
    const mb = Number(/--memory (\d+)m/.exec(command)?.[1]);
    assert.ok(mb > 0, `${name} needs a fixed --memory <N>m cap`);
    return mb;
  });
  const stackMb = capped.reduce((sum, mb) => sum + mb, 0);
  const runBot = read(join(VM, 'run-bot.sh'));
  const [baseMb = 0, withMonitoringMb = 0] = [...runBot.matchAll(/reserve_mb=(\d+)/g)].map((m) => Number(m[1]));
  assert.ok(baseMb > 0 && withMonitoringMb > 0, 'run-bot.sh should set reserve_mb twice');
  assert.ok(
    baseMb + stackMb <= withMonitoringMb,
    `monitoring caps add up to ${stackMb} MB; run-bot.sh reserves ${withMonitoringMb - baseMb} MB for them`,
  );
  assert.ok(
    E2_SMALL_MB - withMonitoringMb >= BOT_MIN_MB,
    `with monitoring on, the bot would get ${E2_SMALL_MB - withMonitoringMb} MB on e2-small (needs ${BOT_MIN_MB})`,
  );
});
