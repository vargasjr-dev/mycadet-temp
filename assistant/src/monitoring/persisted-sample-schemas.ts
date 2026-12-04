import { z } from "zod";

/** Runtime decoders for the monitor’s on-disk JSON formats. */
const containerCpuStatSchema = z.looseObject({
  usageUsec: z.number().nullable(),
  userUsec: z.number().nullable(),
  systemUsec: z.number().nullable(),
  nrPeriods: z.number().nullable(),
  nrThrottled: z.number().nullable(),
  throttledUsec: z.number().nullable(),
});

const containerMemoryEventsSchema = z.looseObject({
  low: z.number(),
  high: z.number(),
  max: z.number(),
  oom: z.number(),
  oomKill: z.number(),
});

const containerMemoryStatSchema = z.looseObject({
  anonBytes: z.number().nullable(),
  fileBytes: z.number().nullable(),
  kernelBytes: z.number().nullable(),
  inactiveFileBytes: z.number().nullable(),
  slabReclaimableBytes: z.number().nullable(),
  slabUnreclaimableBytes: z.number().nullable(),
  unevictableBytes: z.number().nullable(),
  reclaimableBytes: z.number().nullable(),
});

const containerReclaimCountersSchema = z.looseObject({
  pgscanDirect: z.number().nullable(),
  pgstealDirect: z.number().nullable(),
  workingsetRefaultFile: z.number().nullable(),
});

const activeConversationSchema = z.looseObject({
  conversationId: z.string(),
  title: z.string().nullable(),
  originChannel: z.string().nullable(),
  originInterface: z.string().nullable(),
  processingStartedAt: z.number(),
});

const processUsageSchema = z.looseObject({
  pid: z.number(),
  name: z.string(),
  cpuPct: z.number(),
  rssMb: z.number(),
});

const resourceSampleMemorySchema = z.looseObject({
  currentBytes: z.number(),
  limitBytes: z.number().nullable(),
  peakBytes: z.number().nullable(),
  ratio: z.number().nullable(),
});

const resourceSampleDiskSchema = z.looseObject({
  path: z.string(),
  usedMb: z.number(),
  totalMb: z.number(),
  freeMb: z.number(),
});

const resourceSampleDeltasSchema = z.looseObject({
  events: containerMemoryEventsSchema.nullable(),
  reclaim: containerReclaimCountersSchema.nullable(),
  cpu: containerCpuStatSchema.nullable(),
});

export const resourceSampleSchema = z.looseObject({
  ts: z.number(),
  memory: resourceSampleMemorySchema.nullable(),
  memoryStat: containerMemoryStatSchema.nullable().default(null),
  reclaim: containerReclaimCountersSchema.nullable().default(null),
  cpu: containerCpuStatSchema.nullable().default(null),
  events: containerMemoryEventsSchema.nullable().default(null),
  deltas: resourceSampleDeltasSchema.nullable().default(null),
  disk: resourceSampleDiskSchema.nullable(),
  activeConversations: z
    .array(activeConversationSchema)
    .nullable()
    .default(null),
  processes: z.array(processUsageSchema).nullable().optional(),
});

const epollWaitTargetSchema = z.looseObject({
  fd: z.number(),
  watched: z.number(),
  listeningSockets: z.number(),
  sockets: z.number(),
  pipes: z.number(),
  eventfds: z.number(),
  timerfds: z.number(),
  other: z.number(),
});

const stallChildProcessSchema = z.looseObject({
  pid: z.number(),
  comm: z.string(),
  state: z.string().nullable(),
  ageMs: z.number().nullable(),
});

const stallThreadGroupSchema = z.looseObject({
  comm: z.string(),
  state: z.string().nullable(),
  wchan: z.string().nullable(),
  count: z.number(),
});

const stallWaitStateSchema = z.looseObject({
  syscall: z.union([z.number(), z.literal("running")]).nullable(),
  epoll: epollWaitTargetSchema.nullable(),
  children: z.array(stallChildProcessSchema),
  threads: z.array(stallThreadGroupSchema),
});

export const stallCaptureSchema = z.looseObject({
  ts: z.number(),
  daemonPid: z.number(),
  heartbeatAgeMs: z.number(),
  kernelStack: z.string().nullable(),
  processState: z.string().nullable(),
  waitState: stallWaitStateSchema.optional(),
  sample: resourceSampleSchema,
});
