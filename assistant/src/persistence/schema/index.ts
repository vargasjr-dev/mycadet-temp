import { acpRefusedCredentials, acpSessionHistory } from "./acp.js";
import { messageBookmarks } from "./bookmarks.js";
import {
  callEvents,
  callPendingQuestions,
  callSessions,
  externalConversationBindings,
  mediaAssets,
  mediaKeyframes,
  processedCallbacks,
  processingStages,
} from "./calls.js";
import {
  assistantContactMetadata,
  contactChannels,
  contacts,
} from "./contacts.js";
import { conversationGroups } from "./conversation-groups.js";
import { conversationToolSurfaces } from "./conversation-tool-surfaces.js";
import {
  attachments,
  channelInboundEvents,
  channelOutboundPosts,
  conversationCompactionEvents,
  conversationGraphMemoryState,
  conversationKeys,
  conversations,
  messageAttachments,
  messages,
  toolInvocations,
} from "./conversations.js";
import {
  documentComments,
  documentConversations,
  documentRevisions,
  documents,
} from "./documents.js";
import { scopedApprovalGrants } from "./guardian.js";
import { providerConnections } from "./inference.js";
import {
  appPins,
  clientConnectionEvents,
  cronJobs,
  cronRuns,
  flushCheckpoints,
  heartbeatRuns,
  llmRequestLogs,
  llmUsageEvents,
  publishedPages,
  sharedAppLinks,
  telemetryEvents,
  watcherEvents,
  watchers,
} from "./infrastructure.js";
import {
  memoryCheckpoints,
  memoryEmbeddings,
  memoryJobs,
  memoryRetrospectiveState,
  memorySegments,
  memorySummaries,
} from "./memory-core.js";
import {
  activationState,
  memoryGraphEdges,
  memoryGraphNodeEdits,
  memoryGraphNodes,
  memoryGraphTriggers,
} from "./memory-graph.js";
import {
  activationSessions,
  memoryV3InjectedSections,
  memoryV3Selections,
} from "./memory-injection.js";
import {
  conversationAssistantAttentionState,
  conversationAttentionEvents,
  notificationDecisions,
  notificationDeliveries,
  notificationEvents,
  notificationPreferences,
  sequenceEnrollments,
  sequences,
} from "./notifications.js";
import { oauthApps, oauthConnections, oauthProviders } from "./oauth.js";
import { followups } from "./tasks.js";
import { watchTimelineEntries } from "./watch.js";
import { workflowJournal, workflowRuns } from "./workflows.js";

export * from "./acp.js";
export * from "./bookmarks.js";
export * from "./calls.js";
export * from "./contacts.js";
export * from "./conversation-groups.js";
export * from "./conversation-tool-surfaces.js";
export * from "./conversations.js";
export * from "./documents.js";
export * from "./guardian.js";
export * from "./inference.js";
export * from "./infrastructure.js";
export * from "./memory-core.js";
export * from "./memory-graph.js";
export * from "./memory-injection.js";
export * from "./notifications.js";
export * from "./oauth.js";
export * from "./tasks.js";
export * from "./watch.js";
export * from "./workflows.js";

/**
 * The explicit drizzle schema object: every table keyed by its export name.
 * Enumerated by hand so the schema surface stays visible at a glance and
 * consumers can `import { schema }` without a namespace import.
 */
export const schema = {
  acpRefusedCredentials,
  acpSessionHistory,
  activationSessions,
  activationState,
  appPins,
  assistantContactMetadata,
  attachments,
  callEvents,
  callPendingQuestions,
  callSessions,
  channelInboundEvents,
  channelOutboundPosts,
  clientConnectionEvents,
  contactChannels,
  contacts,
  conversationAssistantAttentionState,
  conversationAttentionEvents,
  conversationCompactionEvents,
  conversationGraphMemoryState,
  conversationGroups,
  conversationKeys,
  conversationToolSurfaces,
  conversations,
  cronJobs,
  cronRuns,
  documentComments,
  documentConversations,
  documentRevisions,
  documents,
  externalConversationBindings,
  flushCheckpoints,
  followups,
  heartbeatRuns,
  llmRequestLogs,
  llmUsageEvents,
  mediaAssets,
  mediaKeyframes,
  memoryCheckpoints,
  memoryEmbeddings,
  memoryGraphEdges,
  memoryGraphNodeEdits,
  memoryGraphNodes,
  memoryGraphTriggers,
  memoryJobs,
  memoryRetrospectiveState,
  memorySegments,
  memorySummaries,
  memoryV3InjectedSections,
  memoryV3Selections,
  messageAttachments,
  messageBookmarks,
  messages,
  notificationDecisions,
  notificationDeliveries,
  notificationEvents,
  notificationPreferences,
  oauthApps,
  oauthConnections,
  oauthProviders,
  processedCallbacks,
  processingStages,
  providerConnections,
  publishedPages,
  scopedApprovalGrants,
  sequenceEnrollments,
  sequences,
  sharedAppLinks,
  telemetryEvents,
  toolInvocations,
  watchTimelineEntries,
  watcherEvents,
  watchers,
  workflowJournal,
  workflowRuns,
};
