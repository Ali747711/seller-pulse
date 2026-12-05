import type { InquiryState } from "./domain.js";
import { InvalidStateTransitionError } from "./errors.js";

/**
 * Allowed transitions for `inquiries.state` per docs/SPEC.md section 5.3.
 */
const ALLOWED_TRANSITIONS: Record<InquiryState, readonly InquiryState[]> = {
  new: ["drafting", "answered_elsewhere"],
  drafting: ["awaiting_approval", "draft_failed"],
  draft_failed: ["drafting"],
  awaiting_approval: ["approved", "rejected", "answered_elsewhere", "expired"],
  approved: ["sending"],
  sending: ["sent", "send_failed", "answered_elsewhere"],
  sent: [],
  rejected: [],
  answered_elsewhere: [],
  expired: [],
  send_failed: ["approved"],
};

export function canTransitionInquiryState(from: InquiryState, to: InquiryState): boolean {
  return ALLOWED_TRANSITIONS[from].includes(to);
}

export function assertInquiryTransition(from: InquiryState, to: InquiryState): void {
  if (!canTransitionInquiryState(from, to)) {
    throw new InvalidStateTransitionError(from, to);
  }
}
