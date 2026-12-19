import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { readLanHostMessage, readLanSessionCommand } from './lanSessionProtocol';

type Case<T> = [label: string, allowed: boolean, candidate: T];
interface WireFixture {
  command_base: Record<string, unknown>;
  command_cases: Case<unknown>[];
  session_base: { session: Record<string, unknown> };
  capability_cases: Case<string[]>[];
}

const fixture: WireFixture = JSON.parse(readFileSync(
  'crates/monolith-lan-transport/tests/fixtures/transport-wire-v1.json', 'utf8',
));

test('TypeScript checks the same absolute transport command fixtures as native Rust', () => {
  for (const [label, allowed, command] of fixture.command_cases) {
    assert.equal(Boolean(readLanSessionCommand({ ...fixture.command_base, command })), allowed, label);
  }
});

test('TypeScript checks the same advertised transport capabilities as native Rust', () => {
  for (const [label, allowed, capabilities] of fixture.capability_cases) {
    const candidate = { ...fixture.session_base, session: { ...fixture.session_base.session, capabilities } };
    assert.equal(Boolean(readLanHostMessage(candidate)), allowed, label);
  }
});
