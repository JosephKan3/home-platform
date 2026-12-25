#!/usr/bin/env node
import { App, AspectPriority, Aspects, Validations } from "aws-cdk-lib";
import { AwsSolutionsChecks } from "cdk-nag";
import { accounts, synthesizerFor } from "@josephkan3/config";
import {
  LogRetentionAspect,
  NoManagedEgressAspect,
  RequiredTagsAspect,
} from "@josephkan3/constructs";
import { VtonStack, defaultSourcePath, placeholderSourcePath } from "../lib/vton-stack.js";

const app = new App();

// `-c vtonPlaceholder=true` synthesizes without the app's source, for CI.
const usePlaceholder = app.node.tryGetContext("vtonPlaceholder") === "true";
const sourcePath: unknown = app.node.tryGetContext("vtonSourcePath");

const envName = "prod";

new VtonStack(app, "VtonStack", {
  env: { account: accounts.platform.id, region: accounts.platform.region },
  synthesizer: synthesizerFor(envName),
  description: "VTON web app: one container Lambda, reachable only through the private gateway.",
  envName,
  sourcePath: usePlaceholder
    ? placeholderSourcePath()
    : typeof sourcePath === "string"
      ? sourcePath
      : defaultSourcePath(),
});

Aspects.of(app).add(new NoManagedEgressAspect());
Aspects.of(app).add(new RequiredTagsAspect(), { priority: AspectPriority.READONLY });
Aspects.of(app).add(new LogRetentionAspect());

Validations.of(app).addPlugins(new AwsSolutionsChecks(app, { verbose: true }));
