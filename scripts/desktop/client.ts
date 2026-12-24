import { generateSwiftSDK } from 'stitchkit/server';
import { z } from 'zod';
import { controlHostContract } from '../../src/control/grants/hostContract.ts';
import { controlContract } from '../../src/control/schema/contract.ts';
import { controlEventsContract } from '../../src/control/schema/eventsContract.ts';

/** What the app asks for. The rest of the contract is not compiled into it. */
const CONTROL = [
  'attachment.begin',
  'attachment.cancel',
  'attachment.chunk',
  'attachment.finalize',
  'background.stop',
  'chat.log',
  'command.list',
  'command.run',
  'context.compact',
  'daemon.performance',
  'external.adopt',
  'external.discover',
  'external.history',
  'fleet.list',
  'identity.list',
  'letter.send',
  'mcp.control',
  'mcp.list',
  'message.cancel',
  'message.now',
  'message.pending',
  'message.send',
  'model.list',
  'native.read',
  'native.respond',
  'permission.read',
  'permission.update',
  'project.picture',
  'runtime.list',
  'selection.read',
  'selection.update',
  'session.archive',
  'session.chat',
  'session.create',
  'session.fork',
  'session.get',
  'session.idle',
  'session.keys',
  'session.list',
  'session.pin',
  'session.remove',
  'session.rename',
  'session.restart',
  'session.rewind',
  'session.sleep',
  'session.sleep-idle',
  'session.start',
  'session.stop',
  'session.wake',
  'terminal.interrupt',
  'terminal.model',
  'terminal.prompt',
  'terminal.respond',
  'transcript.read',
  'turn.interrupt',
  'turn.steer',
  'usage.pace',
  'usage.summary',
] as const satisfies ReadonlyArray<keyof typeof controlContract.endpoints>;

const HOST = [
  'account.price',
  'account.probe',
  'grant.list',
  'grant.request.approve',
  'grant.request.deny',
  'grant.request.list',
  'grant.revoke',
  'host.doctor',
  'profile.authLogout',
  'profile.authRespond',
  'profile.authStart',
  'profile.create',
  'profile.list',
  'profile.update',
] as const satisfies ReadonlyArray<keyof typeof controlHostContract.endpoints>;

const EVENTS = [
  'search',
  'watch',
  'watchChatLog',
  'watchNative',
  'watchTranscript',
] as const satisfies ReadonlyArray<keyof typeof controlEventsContract.endpoints>;

/** The schema under a path of field names, whatever makes a field optional or a list on the way. */
function at(schema: z.core.$ZodType, path = ''): z.ZodType {
  let node = bare(schema);
  for (const field of path === '' ? [] : path.split('.')) {
    const next = node instanceof z.ZodObject ? node.shape[field] : undefined;
    if (!next) throw new Error(`The contract has no ${path}: ${field} is missing`);
    node = bare(next);
  }
  if (!(node instanceof z.ZodType)) throw new Error(`${path} is not a schema to name`);
  return node;
}

function bare(node: z.core.$ZodType): z.core.$ZodType {
  if (node instanceof z.ZodArray) return bare(node.element);
  if (node instanceof z.ZodPipe)
    return bare(node.out instanceof z.ZodTransform ? node.in : node.out);
  return 'innerType' in node._zod.def &&
    node._zod.def.innerType instanceof z.core.$ZodType
    ? bare(node._zod.def.innerType)
    : node;
}

/** The names the app writes down. Everything else keeps the name its place in the contract gives it. */
function names(): Record<string, z.ZodType> {
  const { endpoints: control } = controlContract;
  const { endpoints: host } = controlHostContract;
  const { endpoints: events } = controlEventsContract;
  const fleet = control['fleet.list'].output;
  const row = control['session.get'].output;
  const transcript = control['transcript.read'].output;
  const native = control['native.read'].output;
  return {
    Peer: at(control['session.get'].input, 'target'),
    FleetAnswer: at(fleet),
    Machine: at(fleet, 'machines'),
    SessionRow: at(fleet, 'machines.sessions'),
    PlanLimits: at(fleet, 'machines.sessions.planLimits'),
    PlanWindow: at(fleet, 'machines.sessions.planLimits.windows'),
    Account: at(fleet, 'accounts'),
    AccountLimits: at(fleet, 'accounts.limits'),
    AccountWindow: at(fleet, 'accounts.limits.windows'),
    AccountProfile: at(fleet, 'accounts.profiles'),
    ControlSnapshot: at(control['session.list'].output),
    ControlRow: at(row),
    Turn: at(row, 'turn'),
    Capabilities: at(row, 'driverCapabilities'),
    Hold: at(row, 'deliveryHold'),
    UsageLimit: at(row, 'usageLimit'),
    OngoingWork: at(row, 'ongoing'),
    BackgroundWork: at(row, 'ongoing.background'),
    SessionRun: at(row, 'ongoing.runs'),
    RunStep: at(row, 'ongoing.runs.steps'),
    Selection: at(row, 'selection'),
    TurnOptions: at(row, 'selection.options'),
    Transcript: at(transcript),
    Message: at(transcript, 'messages'),
    MessageSubagent: at(transcript, 'messages.agent'),
    MessagePicture: at(transcript, 'messages.image'),
    ChangedFile: at(transcript, 'messages.changes'),
    MessageSender: at(transcript, 'messages.sender'),
    MessageEnvelope: at(transcript, 'messages.envelope'),
    MessagePart: at(transcript, 'messages.parts'),
    MessageLetter: at(transcript, 'messages.letters'),
    Step: at(transcript, 'messages.step'),
    StepKind: at(transcript, 'messages.step.kind'),
    TranscriptEvent: at(events.watchTranscript.stream.item),
    NativeCursor: at(control['native.read'].input, 'cursor'),
    NativeSnapshot: at(native),
    ContentRecord: at(native, 'records'),
    ToolObservation: at(native, 'records.tool'),
    PendingRequest: at(native, 'pending'),
    PendingQuestion: at(native, 'pending.questions'),
    NativeSubagent: at(native, 'subagents'),
    TerminalPrompt: at(control['terminal.prompt'].output),
    TerminalMenu: at(control['terminal.prompt'].output, 'menu'),
    TerminalOption: at(control['terminal.prompt'].output, 'menu.options'),
    ModelCatalog: at(control['model.list'].output),
    CatalogModel: at(control['model.list'].output, 'data'),
    AgentCommand: at(control['command.list'].output, 'data'),
    ToolServer: at(control['mcp.list'].output, 'data'),
    PendingMessage: at(control['message.pending'].output, 'items'),
    MediaType: at(control['attachment.begin'].input, 'mediaType'),
    AttachmentReference: at(control['attachment.finalize'].output),
    Runtime: at(control['runtime.list'].output, 'runtimes'),
    ExternalThread: at(control['external.discover'].output, 'sessions'),
    ExternalEntry: at(control['external.history'].output, 'entries'),
    Letter: at(control['chat.log'].output, 'rows'),
    UsagePace: at(control['usage.pace'].output),
    UsageMinute: at(control['usage.pace'].output, 'minutes'),
    UsageSpender: at(control['usage.pace'].output, 'spenders'),
    UsageBucket: at(control['usage.summary'].output, 'buckets'),
    SearchQuery: at(events.search.input),
    SearchFrame: at(events.search.stream.item),
    ProjectPresentation: at(control['identity.list'].output, 'sessions.presentation'),
    Doctor: at(host['host.doctor'].output),
    Profile: at(host['profile.list'].output, 'profiles'),
    Grant: at(host['grant.list'].output, 'grants'),
    GrantRequest: at(host['grant.request.list'].output, 'requests'),
  };
}

/** The app's side of the control contract as Swift files: types, calls, streams and the socket. */
export function swiftClient(): Record<string, string> {
  return generateSwiftSDK({
    unixSocket: true,
    services: {
      control: { contract: controlContract, operations: [...CONTROL] },
      host: { contract: controlHostContract, operations: [...HOST] },
      events: { contract: controlEventsContract, operations: [...EVENTS] },
    },
    types: names(),
  });
}
