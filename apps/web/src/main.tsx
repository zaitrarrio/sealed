import { MANAGED } from "./lib/managed";

if (MANAGED || /^\/enterprise(?:\/|$)/.test(location.pathname)) {
  void import("./enterprise/main");
} else {
  void import("./standard");
}
