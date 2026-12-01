import assert from 'node:assert/strict';
import test from 'node:test';
import { launchAgent } from './install.mjs';

test('independent health LaunchAgent runs the monitor at load and every five minutes', () => {
  const capture = launchAgent('/node', '/runtime/cli.mjs', '/private/config.json');
  const health = launchAgent('/node', '/runtime/health-monitor.mjs', '/private/config.json', { health: true });
  assert.match(capture, /<string>mx\.store-os\.backups<\/string>/);
  assert.match(capture, /<string>run<\/string>/);
  assert.match(health, /<string>mx\.store-os\.backups\.health<\/string>/);
  assert.match(health, /<string>\/runtime\/health-monitor.mjs<\/string><string>check<\/string>/);
  assert.match(health, /<key>RunAtLoad<\/key><true\/>/);
  assert.match(health, /<key>StartInterval<\/key><integer>300<\/integer>/);
  assert.match(health, /<string>\/private\/health\.err\.log<\/string>/);
  assert.doesNotMatch(health, /StartCalendarInterval|cli\.mjs|agent\.err\.log/);
});
