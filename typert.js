import { z } from 'zod';
import { createTypertRemoteInfo } from '@deepseek-ai/dsh-typert-protocol/remote-info';
import { actionRequest, actionResult, emptyRequest, pinRequest, prepareRequest, prepareResult, snapshot, saveSnoozeSettingsRequest, saveSnoozeSettingsResult } from './lib/schemas.js';

const codec = (name, schema) => ({
  mode: 'strict', typeSymbol: `dsh-t3-inbox-plus#${name}`, create: () => schema,
});
const parameter = (name, schema) => ({
  name, wire: name, source: 'json', codec: codec(name, schema), strictCodec: codec(`${name}:strict`, schema),
});

const $remote = createTypertRemoteInfo({
  package: 'dsh-t3-inbox-plus',
  methods: {
    't3InboxPlus/snapshot': {
      service: 't3InboxPlus', invocation: { kind: 'direct' },
      parameters: [parameter('request', emptyRequest)],
      cancellation: { parameter: 'signal' }, result: codec('Snapshot', snapshot),
    },
    't3InboxPlus/follow': {
      service: 't3InboxPlus', invocation: { kind: 'direct' }, mode: 'stream',
      parameters: [parameter('request', emptyRequest)],
      cancellation: { parameter: 'signal' }, result: codec('SnapshotStream', snapshot),
    },
    't3InboxPlus/act': {
      service: 't3InboxPlus', invocation: { kind: 'direct' },
      parameters: [parameter('request', actionRequest)],
      cancellation: { parameter: 'signal' }, result: codec('ActionResult', actionResult),
    },
    't3InboxPlus/pin': {
      service: 't3InboxPlus', invocation: { kind: 'direct' },
      parameters: [parameter('request', pinRequest)],
      cancellation: { parameter: 'signal' }, result: codec('PinResult', z.strictObject({ pinned: z.boolean() })),
    },
    't3InboxPlus/prepare': {
      service: 't3InboxPlus', invocation: { kind: 'direct' },
      parameters: [parameter('request', prepareRequest)],
      cancellation: { parameter: 'signal' }, result: codec('PrepareResult', prepareResult),
    },
    't3InboxPlus/saveSnoozeSettings': {
      service:'t3InboxPlus', invocation:{kind:'direct'}, parameters:[parameter('request',saveSnoozeSettingsRequest)],
      cancellation:{parameter:'signal'}, result:codec('SnoozeSettingsResult',saveSnoozeSettingsResult),
    },
  },
}, z);

export const TYPERT = {
  package: 'dsh-t3-inbox-plus', face: 'host', schemas: [],
  get invocations() { return $remote.descriptors; },
  model: {
    services: [{
      key: 't3InboxPlus', exportName: 'default', tags: [],
      description: 'Owner-only T3 attention snapshots and durable Inbox mutations.',
      members: [
        { kind: 'method', name: 'snapshot', signature: 'snapshot(request, signal): Promise<InboxSnapshot>' },
        { kind: 'method', name: 'follow', signature: 'follow(request, signal): AsyncIterable<InboxSnapshot>' },
        { kind: 'method', name: 'act', signature: 'act(request, signal): Promise<InboxActionResult>' },
        { kind: 'method', name: 'pin', signature: 'pin(request, signal): Promise<{ pinned: boolean }>' },
        { kind: 'method', name: 'prepare', signature: 'prepare(request, signal): Promise<PrepareResult>' },
        { kind: 'method', name: 'saveSnoozeSettings', signature: 'saveSnoozeSettings(request, signal): Promise<SnoozeSettingsResult>' },
      ],
      types: [],
    }],
    events: [], objects: [],
  },
};
