/* eslint-disable */
import schema from "../schema.js";
import http from "../http.js";
import crons from "../crons.js";
import * as activity from "../activity.js";
import * as agentDocs from "../agentDocs.js";
import * as agentKeys from "../agentKeys.js";
import * as agentRuns from "../agentRuns.js";
import * as attendance from "../attendance.js";
import * as auth from "../auth.js";
import * as builtin_antDesign from "../builtin/antDesign.js";
import * as builtin_gallery_arcoDesign from "../builtin/gallery/arcoDesign.js";
import * as builtin_gallery_arkUi from "../builtin/gallery/arkUi.js";
import * as builtin_gallery_baseWeb from "../builtin/gallery/baseWeb.js";
import * as builtin_gallery_blueprint from "../builtin/gallery/blueprint.js";
import * as builtin_gallery_bulmaReact from "../builtin/gallery/bulmaReact.js";
import * as builtin_gallery_carbon from "../builtin/gallery/carbon.js";
import * as builtin_gallery_chakraUi from "../builtin/gallery/chakraUi.js";
import * as builtin_gallery_evergreen from "../builtin/gallery/evergreen.js";
import * as builtin_gallery_flowbiteReact from "../builtin/gallery/flowbiteReact.js";
import * as builtin_gallery_fluentUi from "../builtin/gallery/fluentUi.js";
import * as builtin_gallery_geistUi from "../builtin/gallery/geistUi.js";
import * as builtin_gallery_gestalt from "../builtin/gallery/gestalt.js";
import * as builtin_gallery_grommet from "../builtin/gallery/grommet.js";
import * as builtin_gallery_headlessUi from "../builtin/gallery/headlessUi.js";
import * as builtin_gallery_heroUi from "../builtin/gallery/heroUi.js";
import * as builtin_gallery_joyUi from "../builtin/gallery/joyUi.js";
import * as builtin_gallery_konstaUi from "../builtin/gallery/konstaUi.js";
import * as builtin_gallery_mantine from "../builtin/gallery/mantine.js";
import * as builtin_gallery_polaris from "../builtin/gallery/polaris.js";
import * as builtin_gallery_primeReact from "../builtin/gallery/primeReact.js";
import * as builtin_gallery_primer from "../builtin/gallery/primer.js";
import * as builtin_gallery_reactAria from "../builtin/gallery/reactAria.js";
import * as builtin_gallery_reactBootstrap from "../builtin/gallery/reactBootstrap.js";
import * as builtin_gallery_reactSpectrum from "../builtin/gallery/reactSpectrum.js";
import * as builtin_gallery_reactstrap from "../builtin/gallery/reactstrap.js";
import * as builtin_gallery_reshaped from "../builtin/gallery/reshaped.js";
import * as builtin_gallery_rsuite from "../builtin/gallery/rsuite.js";
import * as builtin_gallery_semanticUi from "../builtin/gallery/semanticUi.js";
import * as builtin_gallery_themeUi from "../builtin/gallery/themeUi.js";
import * as builtin_gallery_tremor from "../builtin/gallery/tremor.js";
import * as builtin_materialUi from "../builtin/materialUi.js";
import * as builtin_plainHtml from "../builtin/plainHtml.js";
import * as builtin_radixUi from "../builtin/radixUi.js";
import * as builtin_shadcn from "../builtin/shadcn.js";
import * as builtinDesignSystems from "../builtinDesignSystems.js";
import * as builtinGalleryMeta_generated from "../builtinGalleryMeta.generated.js";
import * as comments from "../comments.js";
import * as componentEdits from "../componentEdits.js";
import * as componentImports from "../componentImports.js";
import * as designSystemGallery from "../designSystemGallery.js";
import * as designSystemHealth from "../designSystemHealth.js";
import * as designSystemImports from "../designSystemImports.js";
import * as designSystemPreviewRuns from "../designSystemPreviewRuns.js";
import * as designSystemShots from "../designSystemShots.js";
import * as designSystems from "../designSystems.js";
import * as desktopAuth from "../desktopAuth.js";
import * as dsImportConfig from "../dsImportConfig.js";
import * as dsImportNotify from "../dsImportNotify.js";
import * as editorAgent from "../editorAgent.js";
import * as email from "../email.js";
import * as emailTemplates from "../emailTemplates.js";
import * as exportRuns from "../exportRuns.js";
import * as figma from "../figma.js";
import * as figmaImports from "../figmaImports.js";
import * as folderRelay from "../folderRelay.js";
import * as frames from "../frames.js";
import * as gitConnections from "../gitConnections.js";
import * as gitHostRequests from "../gitHostRequests.js";
import * as gitRefs from "../gitRefs.js";
import * as githubApp from "../githubApp.js";
import * as integrations from "../integrations.js";
import * as journeyImports from "../journeyImports.js";
import * as lib_agentRunDecision from "../lib/agentRunDecision.js";
import * as lib_anthropicModel from "../lib/anthropicModel.js";
import * as lib_appErrors from "../lib/appErrors.js";
import * as lib_appUrl from "../lib/appUrl.js";
import * as lib_attemptId from "../lib/attemptId.js";
import * as lib_buildFailure from "../lib/buildFailure.js";
import * as lib_bundlePeers from "../lib/bundlePeers.js";
import * as lib_componentNaming from "../lib/componentNaming.js";
import * as lib_connectedFolder from "../lib/connectedFolder.js";
import * as lib_designSystemBodies from "../lib/designSystemBodies.js";
import * as lib_designSystemNaming from "../lib/designSystemNaming.js";
import * as lib_devServerAccess from "../lib/devServerAccess.js";
import * as lib_dsImportPublish from "../lib/dsImportPublish.js";
import * as lib_dsReference from "../lib/dsReference.js";
import * as lib_dsScope from "../lib/dsScope.js";
import * as lib_figma from "../lib/figma.js";
import * as lib_figmaAccess from "../lib/figmaAccess.js";
import * as lib_folderRelay from "../lib/folderRelay.js";
import * as lib_frameVersions from "../lib/frameVersions.js";
import * as lib_galleryMeta from "../lib/galleryMeta.js";
import * as lib_gitConnectionSecrets from "../lib/gitConnectionSecrets.js";
import * as lib_gitCredential from "../lib/gitCredential.js";
import * as lib_gitHostLease from "../lib/gitHostLease.js";
import * as lib_gitHostProbes from "../lib/gitHostProbes.js";
import * as lib_githubApp from "../lib/githubApp.js";
import * as lib_handoffImages from "../lib/handoffImages.js";
import * as lib_hostingPlan from "../lib/hostingPlan.js";
import * as lib_liveProject from "../lib/liveProject.js";
import * as lib_localAgentTask from "../lib/localAgentTask.js";
import * as lib_memberBuildFailures from "../lib/memberBuildFailures.js";
import * as lib_oauthState from "../lib/oauthState.js";
import * as lib_operatorLimits from "../lib/operatorLimits.js";
import * as lib_outboundRun from "../lib/outboundRun.js";
import * as lib_packageExports from "../lib/packageExports.js";
import * as lib_pendingEdits from "../lib/pendingEdits.js";
import * as lib_prReviewChildSource from "../lib/prReviewChildSource.js";
import * as lib_prReviewEphemeral from "../lib/prReviewEphemeral.js";
import * as lib_prReviewKey from "../lib/prReviewKey.js";
import * as lib_providerUrls from "../lib/providerUrls.js";
import * as lib_refAdvertisement from "../lib/refAdvertisement.js";
import * as lib_repoCredential from "../lib/repoCredential.js";
import * as lib_repoPath from "../lib/repoPath.js";
import * as lib_repoUpdate from "../lib/repoUpdate.js";
import * as lib_repoUrl from "../lib/repoUrl.js";
import * as lib_runCancel from "../lib/runCancel.js";
import * as lib_runs from "../lib/runs.js";
import * as lib_secretBox from "../lib/secretBox.js";
import * as lib_serverAdmin from "../lib/serverAdmin.js";
import * as lib_serviceTokenUse from "../lib/serviceTokenUse.js";
import * as lib_sharedDoc from "../lib/sharedDoc.js";
import * as lib_signInConfig from "../lib/signInConfig.js";
import * as lib_ssrfGuard from "../lib/ssrfGuard.js";
import * as lib_stateAuthoring from "../lib/stateAuthoring.js";
import * as lib_syncEdits from "../lib/syncEdits.js";
import * as lib_syncVersion from "../lib/syncVersion.js";
import * as lib_textDiff from "../lib/textDiff.js";
import * as lib_trash from "../lib/trash.js";
import * as lib_yjsLog from "../lib/yjsLog.js";
import * as lib_yjsRunReads from "../lib/yjsRunReads.js";
import * as localAgentTasks from "../localAgentTasks.js";
import * as localUser from "../localUser.js";
import * as mcp from "../mcp.js";
import * as mcpWrite from "../mcpWrite.js";
import * as notifications from "../notifications.js";
import * as oauthStates from "../oauthStates.js";
import * as passwordAccounts from "../passwordAccounts.js";
import * as passwordResetLinks from "../passwordResetLinks.js";
import * as play from "../play.js";
import * as prReviewRuns from "../prReviewRuns.js";
import * as presence from "../presence.js";
import * as projectImages from "../projectImages.js";
import * as projectSnapshots from "../projectSnapshots.js";
import * as projects from "../projects.js";
import * as proposalRuns from "../proposalRuns.js";
import * as rateLimits from "../rateLimits.js";
import * as repoSourceFields from "../repoSourceFields.js";
import * as repoUpdates from "../repoUpdates.js";
import * as runFailure from "../runFailure.js";
import * as runFields from "../runFields.js";
import * as runSweep from "../runSweep.js";
import * as serverPeople from "../serverPeople.js";
import * as serverSetup from "../serverSetup.js";
import * as serviceTokens from "../serviceTokens.js";
import * as signInOptions from "../signInOptions.js";
import * as smtp from "../smtp.js";
import * as stateRenderStatus from "../stateRenderStatus.js";
import * as storageSweep from "../storageSweep.js";
import * as sync from "../sync.js";
import * as traceRuns from "../traceRuns.js";
import * as trash from "../trash.js";
import * as upgradeNotice from "../upgradeNotice.js";
import * as users from "../users.js";
import * as workerClaims from "../workerClaims.js";
import * as workerSession from "../workerSession.js";
import * as workspaceApiTokens from "../workspaceApiTokens.js";
import * as workspaces from "../workspaces.js";
import * as yjsCompaction from "../yjsCompaction.js";
import * as yjsLogSweep from "../yjsLogSweep.js";
import * as yjsSchema from "../yjsSchema.js";
import * as yjsUpdates from "../yjsUpdates.js";

export { schema, http, crons };

export const backendModules: Record<string, Record<string, unknown>> = {
  "activity": activity,
  "agentDocs": agentDocs,
  "agentKeys": agentKeys,
  "agentRuns": agentRuns,
  "attendance": attendance,
  "auth": auth,
  "builtin/antDesign": builtin_antDesign,
  "builtin/gallery/arcoDesign": builtin_gallery_arcoDesign,
  "builtin/gallery/arkUi": builtin_gallery_arkUi,
  "builtin/gallery/baseWeb": builtin_gallery_baseWeb,
  "builtin/gallery/blueprint": builtin_gallery_blueprint,
  "builtin/gallery/bulmaReact": builtin_gallery_bulmaReact,
  "builtin/gallery/carbon": builtin_gallery_carbon,
  "builtin/gallery/chakraUi": builtin_gallery_chakraUi,
  "builtin/gallery/evergreen": builtin_gallery_evergreen,
  "builtin/gallery/flowbiteReact": builtin_gallery_flowbiteReact,
  "builtin/gallery/fluentUi": builtin_gallery_fluentUi,
  "builtin/gallery/geistUi": builtin_gallery_geistUi,
  "builtin/gallery/gestalt": builtin_gallery_gestalt,
  "builtin/gallery/grommet": builtin_gallery_grommet,
  "builtin/gallery/headlessUi": builtin_gallery_headlessUi,
  "builtin/gallery/heroUi": builtin_gallery_heroUi,
  "builtin/gallery/joyUi": builtin_gallery_joyUi,
  "builtin/gallery/konstaUi": builtin_gallery_konstaUi,
  "builtin/gallery/mantine": builtin_gallery_mantine,
  "builtin/gallery/polaris": builtin_gallery_polaris,
  "builtin/gallery/primeReact": builtin_gallery_primeReact,
  "builtin/gallery/primer": builtin_gallery_primer,
  "builtin/gallery/reactAria": builtin_gallery_reactAria,
  "builtin/gallery/reactBootstrap": builtin_gallery_reactBootstrap,
  "builtin/gallery/reactSpectrum": builtin_gallery_reactSpectrum,
  "builtin/gallery/reactstrap": builtin_gallery_reactstrap,
  "builtin/gallery/reshaped": builtin_gallery_reshaped,
  "builtin/gallery/rsuite": builtin_gallery_rsuite,
  "builtin/gallery/semanticUi": builtin_gallery_semanticUi,
  "builtin/gallery/themeUi": builtin_gallery_themeUi,
  "builtin/gallery/tremor": builtin_gallery_tremor,
  "builtin/materialUi": builtin_materialUi,
  "builtin/plainHtml": builtin_plainHtml,
  "builtin/radixUi": builtin_radixUi,
  "builtin/shadcn": builtin_shadcn,
  "builtinDesignSystems": builtinDesignSystems,
  "builtinGalleryMeta.generated": builtinGalleryMeta_generated,
  "comments": comments,
  "componentEdits": componentEdits,
  "componentImports": componentImports,
  "designSystemGallery": designSystemGallery,
  "designSystemHealth": designSystemHealth,
  "designSystemImports": designSystemImports,
  "designSystemPreviewRuns": designSystemPreviewRuns,
  "designSystemShots": designSystemShots,
  "designSystems": designSystems,
  "desktopAuth": desktopAuth,
  "dsImportConfig": dsImportConfig,
  "dsImportNotify": dsImportNotify,
  "editorAgent": editorAgent,
  "email": email,
  "emailTemplates": emailTemplates,
  "exportRuns": exportRuns,
  "figma": figma,
  "figmaImports": figmaImports,
  "folderRelay": folderRelay,
  "frames": frames,
  "gitConnections": gitConnections,
  "gitHostRequests": gitHostRequests,
  "gitRefs": gitRefs,
  "githubApp": githubApp,
  "integrations": integrations,
  "journeyImports": journeyImports,
  "lib/agentRunDecision": lib_agentRunDecision,
  "lib/anthropicModel": lib_anthropicModel,
  "lib/appErrors": lib_appErrors,
  "lib/appUrl": lib_appUrl,
  "lib/attemptId": lib_attemptId,
  "lib/buildFailure": lib_buildFailure,
  "lib/bundlePeers": lib_bundlePeers,
  "lib/componentNaming": lib_componentNaming,
  "lib/connectedFolder": lib_connectedFolder,
  "lib/designSystemBodies": lib_designSystemBodies,
  "lib/designSystemNaming": lib_designSystemNaming,
  "lib/devServerAccess": lib_devServerAccess,
  "lib/dsImportPublish": lib_dsImportPublish,
  "lib/dsReference": lib_dsReference,
  "lib/dsScope": lib_dsScope,
  "lib/figma": lib_figma,
  "lib/figmaAccess": lib_figmaAccess,
  "lib/folderRelay": lib_folderRelay,
  "lib/frameVersions": lib_frameVersions,
  "lib/galleryMeta": lib_galleryMeta,
  "lib/gitConnectionSecrets": lib_gitConnectionSecrets,
  "lib/gitCredential": lib_gitCredential,
  "lib/gitHostLease": lib_gitHostLease,
  "lib/gitHostProbes": lib_gitHostProbes,
  "lib/githubApp": lib_githubApp,
  "lib/handoffImages": lib_handoffImages,
  "lib/hostingPlan": lib_hostingPlan,
  "lib/liveProject": lib_liveProject,
  "lib/localAgentTask": lib_localAgentTask,
  "lib/memberBuildFailures": lib_memberBuildFailures,
  "lib/oauthState": lib_oauthState,
  "lib/operatorLimits": lib_operatorLimits,
  "lib/outboundRun": lib_outboundRun,
  "lib/packageExports": lib_packageExports,
  "lib/pendingEdits": lib_pendingEdits,
  "lib/prReviewChildSource": lib_prReviewChildSource,
  "lib/prReviewEphemeral": lib_prReviewEphemeral,
  "lib/prReviewKey": lib_prReviewKey,
  "lib/providerUrls": lib_providerUrls,
  "lib/refAdvertisement": lib_refAdvertisement,
  "lib/repoCredential": lib_repoCredential,
  "lib/repoPath": lib_repoPath,
  "lib/repoUpdate": lib_repoUpdate,
  "lib/repoUrl": lib_repoUrl,
  "lib/runCancel": lib_runCancel,
  "lib/runs": lib_runs,
  "lib/secretBox": lib_secretBox,
  "lib/serverAdmin": lib_serverAdmin,
  "lib/serviceTokenUse": lib_serviceTokenUse,
  "lib/sharedDoc": lib_sharedDoc,
  "lib/signInConfig": lib_signInConfig,
  "lib/ssrfGuard": lib_ssrfGuard,
  "lib/stateAuthoring": lib_stateAuthoring,
  "lib/syncEdits": lib_syncEdits,
  "lib/syncVersion": lib_syncVersion,
  "lib/textDiff": lib_textDiff,
  "lib/trash": lib_trash,
  "lib/yjsLog": lib_yjsLog,
  "lib/yjsRunReads": lib_yjsRunReads,
  "localAgentTasks": localAgentTasks,
  "localUser": localUser,
  "mcp": mcp,
  "mcpWrite": mcpWrite,
  "notifications": notifications,
  "oauthStates": oauthStates,
  "passwordAccounts": passwordAccounts,
  "passwordResetLinks": passwordResetLinks,
  "play": play,
  "prReviewRuns": prReviewRuns,
  "presence": presence,
  "projectImages": projectImages,
  "projectSnapshots": projectSnapshots,
  "projects": projects,
  "proposalRuns": proposalRuns,
  "rateLimits": rateLimits,
  "repoSourceFields": repoSourceFields,
  "repoUpdates": repoUpdates,
  "runFailure": runFailure,
  "runFields": runFields,
  "runSweep": runSweep,
  "serverPeople": serverPeople,
  "serverSetup": serverSetup,
  "serviceTokens": serviceTokens,
  "signInOptions": signInOptions,
  "smtp": smtp,
  "stateRenderStatus": stateRenderStatus,
  "storageSweep": storageSweep,
  "sync": sync,
  "traceRuns": traceRuns,
  "trash": trash,
  "upgradeNotice": upgradeNotice,
  "users": users,
  "workerClaims": workerClaims,
  "workerSession": workerSession,
  "workspaceApiTokens": workspaceApiTokens,
  "workspaces": workspaces,
  "yjsCompaction": yjsCompaction,
  "yjsLogSweep": yjsLogSweep,
  "yjsSchema": yjsSchema,
  "yjsUpdates": yjsUpdates,
};
