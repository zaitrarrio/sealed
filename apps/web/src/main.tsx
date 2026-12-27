import { invitationLanding } from "./lib/invitation-landing";
import { MANAGED } from "./lib/managed";

if (MANAGED || /^\/enterprise(?:\/|$)/.test(location.pathname)) {
  void import("./enterprise/main");
} else {
  invitationLanding.scrub(location, history);
  void import("./standard");
}
