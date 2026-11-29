import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { BrowserProfile } from "@sentra/contracts";
import { getBuiltInProfile } from "../browser/profiles";
import { CALIBRATION_WORKLOAD, PUBLIC_READ_ONLY_WORKLOAD, calibrationWorkloadHash, publicReadOnlyProfiles, publicReadOnlyWorkloadHash } from "./calibration";

function profileOf({ id }: { id: string }): BrowserProfile {
  const profile = getBuiltInProfile(id);
  if (profile === undefined) {
    throw new Error(`built-in profile ${id} is missing`);
  }
  return profile;
}

const allProfiles = ["desktop-baseline", "mobile-layout", "slow-connection", "service-failure", "impatient-user"].map((id) => profileOf({ id }));

describe("public read-only calibration profile mix", () => {
  it("uses the two auto-check screens and drops the adverse profiles", () => {
    assert.deepEqual(
      publicReadOnlyProfiles({ profiles: allProfiles }).map((profile) => profile.id),
      ["desktop-baseline", "mobile-layout"],
    );
  });

  it("uses the one screen that is accepted", () => {
    const mobile = profileOf({ id: "mobile-layout" });
    assert.deepEqual(publicReadOnlyProfiles({ profiles: [mobile] }).map((profile) => profile.id), ["mobile-layout"]);
  });

  it("keeps the accepted list when neither screen is accepted", () => {
    const adverse = allProfiles.filter((profile) => profile.id !== "desktop-baseline" && profile.id !== "mobile-layout");
    assert.deepEqual(publicReadOnlyProfiles({ profiles: adverse }).map((profile) => profile.id), adverse.map((profile) => profile.id));
  });
});

describe("calibration workloads", () => {
  it("names the read-only live workload and keeps both hashes distinct", () => {
    assert.equal(PUBLIC_READ_ONLY_WORKLOAD.id, "public-read-only-load-capture-v1");
    assert.equal(PUBLIC_READ_ONLY_WORKLOAD.perExecutionSteps, 3);
    assert.equal(CALIBRATION_WORKLOAD.perExecutionSteps, 4);
    assert.notEqual(publicReadOnlyWorkloadHash(), calibrationWorkloadHash());
  });
});
