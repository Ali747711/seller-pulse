import { describe, expect, it } from "vitest";
import {
  AlreadyAnsweredError,
  AuthError,
  InvalidStateTransitionError,
  assertInquiryTransition,
  canTransitionInquiryState,
} from "../src/index.js";

describe("inquiry state machine", () => {
  it("allows valid transitions from SPEC 5.3", () => {
    expect(canTransitionInquiryState("new", "drafting")).toBe(true);
    expect(canTransitionInquiryState("new", "answered_elsewhere")).toBe(true);
    expect(canTransitionInquiryState("drafting", "awaiting_approval")).toBe(true);
    expect(canTransitionInquiryState("drafting", "draft_failed")).toBe(true);
    expect(canTransitionInquiryState("draft_failed", "drafting")).toBe(true);
    expect(canTransitionInquiryState("awaiting_approval", "approved")).toBe(true);
    expect(canTransitionInquiryState("awaiting_approval", "rejected")).toBe(true);
    expect(canTransitionInquiryState("awaiting_approval", "answered_elsewhere")).toBe(true);
    expect(canTransitionInquiryState("awaiting_approval", "expired")).toBe(true);
    expect(canTransitionInquiryState("approved", "sending")).toBe(true);
    expect(canTransitionInquiryState("sending", "sent")).toBe(true);
    expect(canTransitionInquiryState("sending", "send_failed")).toBe(true);
    expect(canTransitionInquiryState("sending", "answered_elsewhere")).toBe(true);
    expect(canTransitionInquiryState("send_failed", "approved")).toBe(true);
  });

  it("blocks terminal or skipped transitions", () => {
    expect(canTransitionInquiryState("new", "sent")).toBe(false);
    expect(canTransitionInquiryState("sent", "approved")).toBe(false);
    expect(canTransitionInquiryState("rejected", "approved")).toBe(false);
    expect(() => assertInquiryTransition("new", "sent")).toThrow(InvalidStateTransitionError);
  });
});

describe("typed errors", () => {
  it("sets non-retryable flags on auth and already-answered errors", () => {
    const authErr = new AuthError("bad creds", { httpStatus: 401, platformCode: "GW.AUTHN" });
    expect(authErr.code).toBe("AUTH_FAILED");
    expect(authErr.retryable).toBe(false);
    expect(authErr.httpStatus).toBe(401);

    const dupErr = new AlreadyAnsweredError("already answered", {
      httpStatus: 400,
      platformCode: "ERR-NC-101010",
    });
    expect(dupErr.code).toBe("ALREADY_ANSWERED");
    expect(dupErr.retryable).toBe(false);
  });
});
