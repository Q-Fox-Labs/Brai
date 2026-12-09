// ABOUTME: Keeps synthetic Intake test invocations away from installed listeners.
import {readFileSync, readlinkSync} from 'node:fs';

export function disposableIntakeFixture() {
  if (process.env.INTAKE_TEST_DISPOSABLE !== '1') return false;
  const parent = process.env.INTAKE_TEST_PARENT_NETNS;
  const interfaces = readFileSync('/proc/net/dev', 'utf8').trimEnd().split('\n').slice(2)
    .map(line => line.split(':', 1)[0].trim());
  if (!parent || !/^net:\[[0-9]+\]$/.test(parent) || parent === readlinkSync('/proc/self/ns/net') ||
      interfaces.length !== 1 || interfaces[0] !== 'lo') {
    throw new Error('DISPOSABLE_NETWORK_NAMESPACE_REQUIRED');
  }
  return true;
}
