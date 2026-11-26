import assert from 'node:assert/strict';
import test from 'node:test';
import { moduleURL } from './test-loader.mjs';
const { DescriptorInbox } = await import(await moduleURL(new URL('./descriptor-inbox.ts', import.meta.url)));
const { SharedMirrorSource } = await import(await moduleURL(new URL('./shared-mirror.ts', import.meta.url)));
const entity = entityId => ({ entityId, primitive: 'cube', scale: [1, 1, 1], color: [1, 1, 1, 1] });
function harness() {
    const messages = []; let revision = 0, ack = 0;
    const mirror = new SharedMirrorSource(message => { messages.push(message); revision = message.revision; });
    const inbox = new DescriptorInbox(mirror, () => ack === revision);
    return { mirror, inbox, messages, acknowledge: () => { ack = revision; inbox.flush(); } };
}
test('complete manifests coalesce while reliable lifecycle work is outstanding', () => {
    const h = harness(); h.inbox.accept({ revision: 1, entities: [entity('a')] });
    for (let revision = 2; revision <= 10000; revision++) h.inbox.accept({ revision, entities: [entity(`entity-${revision}`)] });
    assert.equal(h.messages.length, 1); assert.equal(h.mirror.descriptorRevision, 1);
    h.acknowledge(); assert.equal(h.mirror.descriptorRevision, 10000);
    assert.deepEqual(h.messages.map(x => x.type), ['spawn', 'despawn', 'spawn']);
    assert.equal(h.messages.at(-1).entityId, 'entity-10000');
});
test('reconnect retires old resources before accepting a restarted descriptor revision', () => {
    const h = harness(); h.inbox.accept({ revision: 100, entities: [entity('old')] });
    h.inbox.reset(); h.inbox.accept({ revision: 1, entities: [entity('new')] });
    assert.equal(h.messages.length, 1); h.acknowledge();
    assert.equal(h.messages.at(-1).type, 'despawn'); assert.equal(h.mirror.descriptorRevision, -1);
    h.acknowledge(); assert.equal(h.messages.at(-1).type, 'spawn'); assert.equal(h.messages.at(-1).entityId, 'new');
    assert.equal(h.mirror.descriptorRevision, 1);
    assert.ok(h.messages.at(-1).generation > h.messages[0].generation);
});
