// Validates explicit outbound agent ownership against its paired session key.
import { err, ok, type Result } from "@openclaw/normalization-core/result";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import {
  classifySessionKeyShape,
  normalizeAgentId,
  parseAgentSessionKey,
} from "../../routing/session-key.js";

export type AgentSessionOwnerPair = {
  agentId?: string | null;
  agentIdLabel?: string;
  sessionKey?: string | null;
  ownerLabel: string;
  sessionKeyLabel?: string;
};

export type AgentSessionOwnershipFailure =
  | {
      reason: "malformed_session_key";
      sessionKey: string;
      message: string;
    }
  | {
      reason: "owner_mismatch";
      agentId: string;
      sessionAgentId: string;
      message: string;
    };

export class AgentSessionOwnershipError extends Error {
  readonly failure: AgentSessionOwnershipFailure;

  constructor(failure: AgentSessionOwnershipFailure) {
    super(failure.message);
    this.name = "AgentSessionOwnershipError";
    this.failure = failure;
  }
}

export function validateAgentSessionOwnerPair(
  params: AgentSessionOwnerPair,
): Result<undefined, AgentSessionOwnershipFailure> {
  const sessionKey = normalizeOptionalString(params.sessionKey);
  if (!sessionKey) {
    return ok(undefined);
  }
  const sessionKeyLabel = params.sessionKeyLabel ?? "session key";
  if (classifySessionKeyShape(sessionKey) === "malformed_agent") {
    return err({
      reason: "malformed_session_key",
      sessionKey,
      message: `${params.ownerLabel} ${sessionKeyLabel} "${sessionKey}" is malformed; expected "agent:<agentId>:<session>"`,
    });
  }

  const explicitAgentId = normalizeOptionalString(params.agentId);
  const parsedSessionKey = parseAgentSessionKey(sessionKey);
  if (!explicitAgentId || !parsedSessionKey) {
    return ok(undefined);
  }
  const agentId = normalizeAgentId(explicitAgentId);
  const sessionAgentId = normalizeAgentId(parsedSessionKey.agentId);
  if (agentId === sessionAgentId) {
    return ok(undefined);
  }
  return err({
    reason: "owner_mismatch",
    agentId,
    sessionAgentId,
    message: `${params.ownerLabel} ${params.agentIdLabel ?? "agentId"} "${agentId}" does not match ${sessionKeyLabel} agent "${sessionAgentId}"`,
  });
}

export function validateAgentSessionOwnerPairs(
  pairs: readonly AgentSessionOwnerPair[],
): Result<undefined, AgentSessionOwnershipFailure> {
  // Each declaration owns only its paired key. Control, policy, and transcript
  // sessions can intentionally belong to different agents in one delivery.
  for (const pair of pairs) {
    const result = validateAgentSessionOwnerPair(pair);
    if (!result.ok) {
      return result;
    }
  }
  return ok(undefined);
}

export function assertAgentSessionOwnerPairs(pairs: readonly AgentSessionOwnerPair[]): void {
  const result = validateAgentSessionOwnerPairs(pairs);
  if (!result.ok) {
    throw new AgentSessionOwnershipError(result.error);
  }
}

export function validateOutboundDeliverySessionOwnership(params: {
  ownerLabel: string;
  session?: { agentId?: string | null; key?: string | null; policyKey?: string | null };
  mirror?: { agentId?: string | null; sessionKey?: string | null };
}): Result<undefined, AgentSessionOwnershipFailure> {
  // policyKey selects delivery policy and can intentionally name another agent;
  // only the canonical control key and transcript mirror declare ownership.
  return validateAgentSessionOwnerPairs([
    {
      ownerLabel: params.ownerLabel,
      agentId: params.session?.agentId,
      sessionKey: params.session?.key,
    },
    {
      ownerLabel: params.ownerLabel,
      agentId: params.mirror?.agentId,
      sessionKey: params.mirror?.sessionKey,
      sessionKeyLabel: "mirror session key",
    },
  ]);
}

export function assertOutboundDeliverySessionOwnership(params: {
  ownerLabel: string;
  session?: { agentId?: string | null; key?: string | null; policyKey?: string | null };
  mirror?: { agentId?: string | null; sessionKey?: string | null };
}): void {
  const result = validateOutboundDeliverySessionOwnership(params);
  if (!result.ok) {
    throw new AgentSessionOwnershipError(result.error);
  }
}
