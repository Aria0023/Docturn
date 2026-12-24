import type { Express, RequestHandler } from "express";
import { registerAuthRoutes } from "../auth.js";
import { registerAmionRoutes } from "./amion.js";
import { registerAssignmentRoutes } from "./assignments.js";
import { registerBillingRoutes } from "./billing.js";
import { registerDevBillingRoutes } from "./dev-billing.js";
import { registerStripeWebhookRoutes } from "./stripe-webhook.js";
import { registerBoardRoutes } from "./board.js";
import { registerBroadcastRoutes } from "./broadcasts.js";
import { registerCareTeamRoutes } from "./careteam.js";
import { registerComplianceRoutes } from "./compliance.js";
import { registerConsultServiceRoutes } from "./consult-services.js";
import { registerDevRoutes } from "./dev.js";
import { registerDirectoryRoutes } from "./directory.js";
import { registerErRoutes } from "./er.js";
import { registerHealthRoutes } from "./health.js";
import { registerBatchRoutes } from "./batch.js";
import { registerIntegrationRoutes } from "./integrations.js";
import { registerMessagingRoutes } from "./messaging.js";
import { registerMetricsRoutes } from "./metrics.js";
import { registerReportsRoutes } from "./reports.js";
import { registerReportingRoutes } from "./reporting.js";
import { registerCodeRoutes } from "./codes.js";
import { registerAdtRoutes } from "./adt.js";
import { registerResultsRoutes } from "./results.js";
import { registerHandoffRoutes } from "./handoffs.js";
import { registerDemoGateRoutes } from "../demo-gate.js";
import { registerMfaRoutes } from "./mfa.js";
import { registerMobileRoutes } from "./mobile.js";
import { registerModuleRoutes } from "./modules.js";
import { registerOrgSecurityRoutes } from "./org-security.js";
import { registerDevPlatformRoutes } from "./dev-platform.js";
import { registerOnCallRoutes } from "./oncall.js";
import { registerAccountRoutes } from "./accounts.js";
import { registerAlertReachRoutes } from "./alert-reach.js";
import { registerHospitalSetupRoutes } from "./hospital-setup.js";
import { registerAdmissionsRoutes } from "./admissions.js";
import { registerOrgRoutes } from "./org.js";
import { registerPatientRoutes } from "./patients.js";
import { registerProviderRoutes } from "./providers.js";
import { registerReminderRoutes } from "./reminders.js";
import { registerPinRoutes } from "./pin.js";
import { registerAlertSoundRoutes } from "./alert-sounds.js";
import { registerThemeRoutes } from "./themes.js";
import { registerScimRoutes } from "../scim/users.js";
import { registerScimTokenRoutes } from "./scim-tokens.js";
import { registerSessionPolicyRoutes } from "./session-policy.js";
import { registerDeviceRoutes } from "./devices.js";
import { registerSettingsRoutes } from "./settings.js";
import { registerShiftRoutes } from "./shift.js";
import { registerScheduleSelfRoutes } from "./schedule-self.js";
import { registerSmsRoutes } from "./sms.js";
import { registerSsoRoutes } from "./sso.js";
import { registerWellKnownRoutes } from "./well-known.js";
import { registerLegalRoutes } from "./legal.js";
import { registerWebsiteRoutes } from "./website.js";
import { registerOwnerConsoleRoutes } from "./owner-console.js";
import { registerDemoLiveRoutes } from "./demo-live.js";

/** Mount every REST route onto the app. */
export function registerRoutes(app: Express) {
  registerHealthRoutes(app);
  registerBatchRoutes(app);
  registerWellKnownRoutes(app);
  registerLegalRoutes(app);
  // registerAuthRoutes mounts the app-lock, MFA-enrolment and password-change
  // gates: every /api route that needs a session is registered AFTER it.
  registerAuthRoutes(app);
  // Owner's console (before the website and billing routes: it files the
  // audit row for their personal-data list reads).
  registerOwnerConsoleRoutes(app);
  registerWebsiteRoutes(app);
  registerDemoLiveRoutes(app);
  registerMfaRoutes(app);
  registerProviderRoutes(app);
  registerPatientRoutes(app);
  registerAssignmentRoutes(app);
  registerAdmissionsRoutes(app);
  registerMessagingRoutes(app);
  registerDirectoryRoutes(app);
  registerReminderRoutes(app);
  registerPinRoutes(app);
  registerAlertSoundRoutes(app);
  registerThemeRoutes(app);
  registerMetricsRoutes(app);
  registerReportsRoutes(app);
  registerReportingRoutes(app);
  registerCodeRoutes(app);
  registerAdtRoutes(app);
  registerResultsRoutes(app);
  registerHandoffRoutes(app);
  registerDemoGateRoutes(app);
  registerOrgRoutes(app);
  registerConsultServiceRoutes(app);
  registerSettingsRoutes(app);
  registerSessionPolicyRoutes(app);
  registerDeviceRoutes(app);
  registerScimTokenRoutes(app);
  registerSsoRoutes(app);
  // SCIM 2.0 at /scim/v2 (E2.2): outside /api, authenticated by a per-org
  // bearer token, with its own body parser for application/scim+json.
  registerScimRoutes(app, (app.locals.scimJson as RequestHandler | undefined) ?? ((_q, _s, n) => n()));
  registerShiftRoutes(app);
  registerScheduleSelfRoutes(app);
  registerComplianceRoutes(app);
  registerCareTeamRoutes(app);
  registerBoardRoutes(app);
  registerBroadcastRoutes(app);
  registerErRoutes(app);
  registerSmsRoutes(app);
  registerDevRoutes(app);
  // Organization billing (docs/BILLING.md): the hospital's own screen (module
  // `billing`, default off) and the operator's console (developer only, never
  // module-gated — the console has to work in order to switch billing on).
  registerBillingRoutes(app);
  registerDevBillingRoutes(app);
  // Stripe's webhook, OUTSIDE /api: unauthenticated (the signature IS the
  // authentication), with its own raw-body parser and its own rate-limit
  // budget, so a retrying Stripe can never spend a clinician's.
  registerStripeWebhookRoutes(app);
  registerMobileRoutes(app);
  registerAmionRoutes(app);
  registerModuleRoutes(app);
  // Organization security + role restrictions, and the operator routes that
  // span organizations (per-org sign-out, audit search, platform notice).
  registerOrgSecurityRoutes(app);
  registerDevPlatformRoutes(app);
  registerIntegrationRoutes(app);
  registerOnCallRoutes(app);
  registerAccountRoutes(app);
  registerAlertReachRoutes(app);
  registerHospitalSetupRoutes(app);
}
