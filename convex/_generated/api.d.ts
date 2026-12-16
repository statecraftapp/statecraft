/* eslint-disable */
/**
 * Generated `api` utility.
 *
 * THIS CODE IS AUTOMATICALLY GENERATED.
 *
 * To regenerate, run `npx convex dev`.
 * @module
 */

import type * as activity from "../activity.js";
import type * as agentDocs from "../agentDocs.js";
import type * as agentKeys from "../agentKeys.js";
import type * as agentRuns from "../agentRuns.js";
import type * as attendance from "../attendance.js";
import type * as auth from "../auth.js";
import type * as builtin_antDesign from "../builtin/antDesign.js";
import type * as builtin_gallery_arcoDesign from "../builtin/gallery/arcoDesign.js";
import type * as builtin_gallery_arkUi from "../builtin/gallery/arkUi.js";
import type * as builtin_gallery_baseWeb from "../builtin/gallery/baseWeb.js";
import type * as builtin_gallery_blueprint from "../builtin/gallery/blueprint.js";
import type * as builtin_gallery_bulmaReact from "../builtin/gallery/bulmaReact.js";
import type * as builtin_gallery_carbon from "../builtin/gallery/carbon.js";
import type * as builtin_gallery_chakraUi from "../builtin/gallery/chakraUi.js";
import type * as builtin_gallery_evergreen from "../builtin/gallery/evergreen.js";
import type * as builtin_gallery_flowbiteReact from "../builtin/gallery/flowbiteReact.js";
import type * as builtin_gallery_fluentUi from "../builtin/gallery/fluentUi.js";
import type * as builtin_gallery_geistUi from "../builtin/gallery/geistUi.js";
import type * as builtin_gallery_gestalt from "../builtin/gallery/gestalt.js";
import type * as builtin_gallery_grommet from "../builtin/gallery/grommet.js";
import type * as builtin_gallery_headlessUi from "../builtin/gallery/headlessUi.js";
import type * as builtin_gallery_heroUi from "../builtin/gallery/heroUi.js";
import type * as builtin_gallery_joyUi from "../builtin/gallery/joyUi.js";
import type * as builtin_gallery_konstaUi from "../builtin/gallery/konstaUi.js";
import type * as builtin_gallery_mantine from "../builtin/gallery/mantine.js";
import type * as builtin_gallery_polaris from "../builtin/gallery/polaris.js";
import type * as builtin_gallery_primeReact from "../builtin/gallery/primeReact.js";
import type * as builtin_gallery_primer from "../builtin/gallery/primer.js";
import type * as builtin_gallery_reactAria from "../builtin/gallery/reactAria.js";
import type * as builtin_gallery_reactBootstrap from "../builtin/gallery/reactBootstrap.js";
import type * as builtin_gallery_reactSpectrum from "../builtin/gallery/reactSpectrum.js";
import type * as builtin_gallery_reactstrap from "../builtin/gallery/reactstrap.js";
import type * as builtin_gallery_reshaped from "../builtin/gallery/reshaped.js";
import type * as builtin_gallery_rsuite from "../builtin/gallery/rsuite.js";
import type * as builtin_gallery_semanticUi from "../builtin/gallery/semanticUi.js";
import type * as builtin_gallery_themeUi from "../builtin/gallery/themeUi.js";
import type * as builtin_gallery_tremor from "../builtin/gallery/tremor.js";
import type * as builtin_materialUi from "../builtin/materialUi.js";
import type * as builtin_plainHtml from "../builtin/plainHtml.js";
import type * as builtin_radixUi from "../builtin/radixUi.js";
import type * as builtin_shadcn from "../builtin/shadcn.js";
import type * as builtinDesignSystems from "../builtinDesignSystems.js";
import type * as comments from "../comments.js";
import type * as componentEdits from "../componentEdits.js";
import type * as componentImports from "../componentImports.js";
import type * as crons from "../crons.js";
import type * as designSystemGallery from "../designSystemGallery.js";
import type * as designSystemHealth from "../designSystemHealth.js";
import type * as designSystemImports from "../designSystemImports.js";
import type * as designSystemPreviewRuns from "../designSystemPreviewRuns.js";
import type * as designSystemShots from "../designSystemShots.js";
import type * as designSystems from "../designSystems.js";
import type * as desktopAuth from "../desktopAuth.js";
import type * as dsImportConfig from "../dsImportConfig.js";
import type * as dsImportNotify from "../dsImportNotify.js";
import type * as editorAgent from "../editorAgent.js";
import type * as email from "../email.js";
import type * as emailTemplates from "../emailTemplates.js";
import type * as exportRuns from "../exportRuns.js";
import type * as figma from "../figma.js";
import type * as figmaImports from "../figmaImports.js";
import type * as folderRelay from "../folderRelay.js";
import type * as gitConnections from "../gitConnections.js";
import type * as gitHostRequests from "../gitHostRequests.js";
import type * as gitRefs from "../gitRefs.js";
import type * as githubApp from "../githubApp.js";
import type * as http from "../http.js";
import type * as integrations from "../integrations.js";
import type * as journeyImports from "../journeyImports.js";
import type * as lib_agentRunDecision from "../lib/agentRunDecision.js";
import type * as lib_anthropicModel from "../lib/anthropicModel.js";
import type * as lib_appErrors from "../lib/appErrors.js";
import type * as lib_appUrl from "../lib/appUrl.js";
import type * as lib_attemptId from "../lib/attemptId.js";
import type * as lib_bundlePeers from "../lib/bundlePeers.js";
import type * as lib_componentNaming from "../lib/componentNaming.js";
import type * as lib_connectedFolder from "../lib/connectedFolder.js";
import type * as lib_designSystemBodies from "../lib/designSystemBodies.js";
import type * as lib_designSystemNaming from "../lib/designSystemNaming.js";
import type * as lib_devServerAccess from "../lib/devServerAccess.js";
import type * as lib_dsImportPublish from "../lib/dsImportPublish.js";
import type * as lib_dsReference from "../lib/dsReference.js";
import type * as lib_dsScope from "../lib/dsScope.js";
import type * as lib_figma from "../lib/figma.js";
import type * as lib_figmaAccess from "../lib/figmaAccess.js";
import type * as lib_folderRelay from "../lib/folderRelay.js";
import type * as lib_galleryMeta from "../lib/galleryMeta.js";
import type * as lib_gitConnectionSecrets from "../lib/gitConnectionSecrets.js";
import type * as lib_gitCredential from "../lib/gitCredential.js";
import type * as lib_gitHostLease from "../lib/gitHostLease.js";
import type * as lib_gitHostProbes from "../lib/gitHostProbes.js";
import type * as lib_githubApp from "../lib/githubApp.js";
import type * as lib_handoffImages from "../lib/handoffImages.js";
import type * as lib_hostingPlan from "../lib/hostingPlan.js";
import type * as lib_localAgentTask from "../lib/localAgentTask.js";
import type * as lib_oauthState from "../lib/oauthState.js";
import type * as lib_operatorLimits from "../lib/operatorLimits.js";
import type * as lib_outboundRun from "../lib/outboundRun.js";
import type * as lib_pendingEdits from "../lib/pendingEdits.js";
import type * as lib_prReviewChildSource from "../lib/prReviewChildSource.js";
import type * as lib_prReviewKey from "../lib/prReviewKey.js";
import type * as lib_providerUrls from "../lib/providerUrls.js";
import type * as lib_refAdvertisement from "../lib/refAdvertisement.js";
import type * as lib_repoCredential from "../lib/repoCredential.js";
import type * as lib_repoPath from "../lib/repoPath.js";
import type * as lib_repoUpdate from "../lib/repoUpdate.js";
import type * as lib_repoUrl from "../lib/repoUrl.js";
import type * as lib_runCancel from "../lib/runCancel.js";
import type * as lib_runs from "../lib/runs.js";
import type * as lib_secretBox from "../lib/secretBox.js";
import type * as lib_serverAdmin from "../lib/serverAdmin.js";
import type * as lib_serviceTokenGate from "../lib/serviceTokenGate.js";
import type * as lib_serviceTokenUse from "../lib/serviceTokenUse.js";
import type * as lib_signInConfig from "../lib/signInConfig.js";
import type * as lib_ssrfGuard from "../lib/ssrfGuard.js";
import type * as lib_stateAuthoring from "../lib/stateAuthoring.js";
import type * as lib_textDiff from "../lib/textDiff.js";
import type * as lib_yjsLog from "../lib/yjsLog.js";
import type * as lib_yjsRunReads from "../lib/yjsRunReads.js";
import type * as localAgentTasks from "../localAgentTasks.js";
import type * as localUser from "../localUser.js";
import type * as mcp from "../mcp.js";
import type * as mcpWrite from "../mcpWrite.js";
import type * as notifications from "../notifications.js";
import type * as oauthStates from "../oauthStates.js";
import type * as passwordAccounts from "../passwordAccounts.js";
import type * as passwordResetLinks from "../passwordResetLinks.js";
import type * as play from "../play.js";
import type * as prReviewRuns from "../prReviewRuns.js";
import type * as presence from "../presence.js";
import type * as projectImages from "../projectImages.js";
import type * as projectSnapshots from "../projectSnapshots.js";
import type * as projects from "../projects.js";
import type * as proposalRuns from "../proposalRuns.js";
import type * as rateLimits from "../rateLimits.js";
import type * as repoSourceFields from "../repoSourceFields.js";
import type * as repoUpdates from "../repoUpdates.js";
import type * as runFailure from "../runFailure.js";
import type * as runFields from "../runFields.js";
import type * as runSweep from "../runSweep.js";
import type * as serverPeople from "../serverPeople.js";
import type * as serverSetup from "../serverSetup.js";
import type * as serviceTokens from "../serviceTokens.js";
import type * as signInOptions from "../signInOptions.js";
import type * as smtp from "../smtp.js";
import type * as stateRenderStatus from "../stateRenderStatus.js";
import type * as storageSweep from "../storageSweep.js";
import type * as traceRuns from "../traceRuns.js";
import type * as users from "../users.js";
import type * as workerClaims from "../workerClaims.js";
import type * as workerSession from "../workerSession.js";
import type * as workspaceApiTokens from "../workspaceApiTokens.js";
import type * as workspaces from "../workspaces.js";
import type * as yjsCompaction from "../yjsCompaction.js";
import type * as yjsLogSweep from "../yjsLogSweep.js";
import type * as yjsSchema from "../yjsSchema.js";
import type * as yjsUpdates from "../yjsUpdates.js";

import type {
  ApiFromModules,
  FilterApi,
  FunctionReference,
} from "convex/server";

declare const fullApi: ApiFromModules<{
  activity: typeof activity;
  agentDocs: typeof agentDocs;
  agentKeys: typeof agentKeys;
  agentRuns: typeof agentRuns;
  attendance: typeof attendance;
  auth: typeof auth;
  "builtin/antDesign": typeof builtin_antDesign;
  "builtin/gallery/arcoDesign": typeof builtin_gallery_arcoDesign;
  "builtin/gallery/arkUi": typeof builtin_gallery_arkUi;
  "builtin/gallery/baseWeb": typeof builtin_gallery_baseWeb;
  "builtin/gallery/blueprint": typeof builtin_gallery_blueprint;
  "builtin/gallery/bulmaReact": typeof builtin_gallery_bulmaReact;
  "builtin/gallery/carbon": typeof builtin_gallery_carbon;
  "builtin/gallery/chakraUi": typeof builtin_gallery_chakraUi;
  "builtin/gallery/evergreen": typeof builtin_gallery_evergreen;
  "builtin/gallery/flowbiteReact": typeof builtin_gallery_flowbiteReact;
  "builtin/gallery/fluentUi": typeof builtin_gallery_fluentUi;
  "builtin/gallery/geistUi": typeof builtin_gallery_geistUi;
  "builtin/gallery/gestalt": typeof builtin_gallery_gestalt;
  "builtin/gallery/grommet": typeof builtin_gallery_grommet;
  "builtin/gallery/headlessUi": typeof builtin_gallery_headlessUi;
  "builtin/gallery/heroUi": typeof builtin_gallery_heroUi;
  "builtin/gallery/joyUi": typeof builtin_gallery_joyUi;
  "builtin/gallery/konstaUi": typeof builtin_gallery_konstaUi;
  "builtin/gallery/mantine": typeof builtin_gallery_mantine;
  "builtin/gallery/polaris": typeof builtin_gallery_polaris;
  "builtin/gallery/primeReact": typeof builtin_gallery_primeReact;
  "builtin/gallery/primer": typeof builtin_gallery_primer;
  "builtin/gallery/reactAria": typeof builtin_gallery_reactAria;
  "builtin/gallery/reactBootstrap": typeof builtin_gallery_reactBootstrap;
  "builtin/gallery/reactSpectrum": typeof builtin_gallery_reactSpectrum;
  "builtin/gallery/reactstrap": typeof builtin_gallery_reactstrap;
  "builtin/gallery/reshaped": typeof builtin_gallery_reshaped;
  "builtin/gallery/rsuite": typeof builtin_gallery_rsuite;
  "builtin/gallery/semanticUi": typeof builtin_gallery_semanticUi;
  "builtin/gallery/themeUi": typeof builtin_gallery_themeUi;
  "builtin/gallery/tremor": typeof builtin_gallery_tremor;
  "builtin/materialUi": typeof builtin_materialUi;
  "builtin/plainHtml": typeof builtin_plainHtml;
  "builtin/radixUi": typeof builtin_radixUi;
  "builtin/shadcn": typeof builtin_shadcn;
  builtinDesignSystems: typeof builtinDesignSystems;
  comments: typeof comments;
  componentEdits: typeof componentEdits;
  componentImports: typeof componentImports;
  crons: typeof crons;
  designSystemGallery: typeof designSystemGallery;
  designSystemHealth: typeof designSystemHealth;
  designSystemImports: typeof designSystemImports;
  designSystemPreviewRuns: typeof designSystemPreviewRuns;
  designSystemShots: typeof designSystemShots;
  designSystems: typeof designSystems;
  desktopAuth: typeof desktopAuth;
  dsImportConfig: typeof dsImportConfig;
  dsImportNotify: typeof dsImportNotify;
  editorAgent: typeof editorAgent;
  email: typeof email;
  emailTemplates: typeof emailTemplates;
  exportRuns: typeof exportRuns;
  figma: typeof figma;
  figmaImports: typeof figmaImports;
  folderRelay: typeof folderRelay;
  gitConnections: typeof gitConnections;
  gitHostRequests: typeof gitHostRequests;
  gitRefs: typeof gitRefs;
  githubApp: typeof githubApp;
  http: typeof http;
  integrations: typeof integrations;
  journeyImports: typeof journeyImports;
  "lib/agentRunDecision": typeof lib_agentRunDecision;
  "lib/anthropicModel": typeof lib_anthropicModel;
  "lib/appErrors": typeof lib_appErrors;
  "lib/appUrl": typeof lib_appUrl;
  "lib/attemptId": typeof lib_attemptId;
  "lib/bundlePeers": typeof lib_bundlePeers;
  "lib/componentNaming": typeof lib_componentNaming;
  "lib/connectedFolder": typeof lib_connectedFolder;
  "lib/designSystemBodies": typeof lib_designSystemBodies;
  "lib/designSystemNaming": typeof lib_designSystemNaming;
  "lib/devServerAccess": typeof lib_devServerAccess;
  "lib/dsImportPublish": typeof lib_dsImportPublish;
  "lib/dsReference": typeof lib_dsReference;
  "lib/dsScope": typeof lib_dsScope;
  "lib/figma": typeof lib_figma;
  "lib/figmaAccess": typeof lib_figmaAccess;
  "lib/folderRelay": typeof lib_folderRelay;
  "lib/galleryMeta": typeof lib_galleryMeta;
  "lib/gitConnectionSecrets": typeof lib_gitConnectionSecrets;
  "lib/gitCredential": typeof lib_gitCredential;
  "lib/gitHostLease": typeof lib_gitHostLease;
  "lib/gitHostProbes": typeof lib_gitHostProbes;
  "lib/githubApp": typeof lib_githubApp;
  "lib/handoffImages": typeof lib_handoffImages;
  "lib/hostingPlan": typeof lib_hostingPlan;
  "lib/localAgentTask": typeof lib_localAgentTask;
  "lib/oauthState": typeof lib_oauthState;
  "lib/operatorLimits": typeof lib_operatorLimits;
  "lib/outboundRun": typeof lib_outboundRun;
  "lib/pendingEdits": typeof lib_pendingEdits;
  "lib/prReviewChildSource": typeof lib_prReviewChildSource;
  "lib/prReviewKey": typeof lib_prReviewKey;
  "lib/providerUrls": typeof lib_providerUrls;
  "lib/refAdvertisement": typeof lib_refAdvertisement;
  "lib/repoCredential": typeof lib_repoCredential;
  "lib/repoPath": typeof lib_repoPath;
  "lib/repoUpdate": typeof lib_repoUpdate;
  "lib/repoUrl": typeof lib_repoUrl;
  "lib/runCancel": typeof lib_runCancel;
  "lib/runs": typeof lib_runs;
  "lib/secretBox": typeof lib_secretBox;
  "lib/serverAdmin": typeof lib_serverAdmin;
  "lib/serviceTokenGate": typeof lib_serviceTokenGate;
  "lib/serviceTokenUse": typeof lib_serviceTokenUse;
  "lib/signInConfig": typeof lib_signInConfig;
  "lib/ssrfGuard": typeof lib_ssrfGuard;
  "lib/stateAuthoring": typeof lib_stateAuthoring;
  "lib/textDiff": typeof lib_textDiff;
  "lib/yjsLog": typeof lib_yjsLog;
  "lib/yjsRunReads": typeof lib_yjsRunReads;
  localAgentTasks: typeof localAgentTasks;
  localUser: typeof localUser;
  mcp: typeof mcp;
  mcpWrite: typeof mcpWrite;
  notifications: typeof notifications;
  oauthStates: typeof oauthStates;
  passwordAccounts: typeof passwordAccounts;
  passwordResetLinks: typeof passwordResetLinks;
  play: typeof play;
  prReviewRuns: typeof prReviewRuns;
  presence: typeof presence;
  projectImages: typeof projectImages;
  projectSnapshots: typeof projectSnapshots;
  projects: typeof projects;
  proposalRuns: typeof proposalRuns;
  rateLimits: typeof rateLimits;
  repoSourceFields: typeof repoSourceFields;
  repoUpdates: typeof repoUpdates;
  runFailure: typeof runFailure;
  runFields: typeof runFields;
  runSweep: typeof runSweep;
  serverPeople: typeof serverPeople;
  serverSetup: typeof serverSetup;
  serviceTokens: typeof serviceTokens;
  signInOptions: typeof signInOptions;
  smtp: typeof smtp;
  stateRenderStatus: typeof stateRenderStatus;
  storageSweep: typeof storageSweep;
  traceRuns: typeof traceRuns;
  users: typeof users;
  workerClaims: typeof workerClaims;
  workerSession: typeof workerSession;
  workspaceApiTokens: typeof workspaceApiTokens;
  workspaces: typeof workspaces;
  yjsCompaction: typeof yjsCompaction;
  yjsLogSweep: typeof yjsLogSweep;
  yjsSchema: typeof yjsSchema;
  yjsUpdates: typeof yjsUpdates;
}>;

/**
 * A utility for referencing Convex functions in your app's public API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = api.myModule.myFunction;
 * ```
 */
export declare const api: FilterApi<
  typeof fullApi,
  FunctionReference<any, "public">
>;

/**
 * A utility for referencing Convex functions in your app's internal API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = internal.myModule.myFunction;
 * ```
 */
export declare const internal: FilterApi<
  typeof fullApi,
  FunctionReference<any, "internal">
>;

export declare const components: {
  rateLimiter: import("@convex-dev/rate-limiter/_generated/component.js").ComponentApi<"rateLimiter">;
};
