import { defineTranslations, useTranslation } from "@getpaseo/plugin/client";

export const pluginMessages = defineTranslations({
  resources: {
    en: {
      title: "Model Pulse",
      slashDescription:
        "Run a background model fingerprint check (3 isolated requests); use /pulse panel for setup, install, and history",
    },
    zh: {
      title: "模型检测",
      slashDescription:
        "一键后台检测模型指纹（将发起 3 次独立请求）；输入 /pulse panel 打开手动、安装与历史面板",
    },
  },
});

const CJK_RE = /[\u4e00-\u9fff]/;

/**
 * Returns false for Simplified Chinese and all zh* locales; true for English and all other locales.
 */
export function isEnglishLocale(locale: string | null | undefined): boolean {
  const normalized = locale?.trim().toLowerCase() ?? "";
  if (!normalized) return true;
  return !(normalized === "zh" || normalized.startsWith("zh-") || normalized.startsWith("zh_"));
}

/**
 * Reactive locale hook backed by Paseo's official plugin translation runtime.
 * Returns false for zh* locales and true for English and all other locales.
 */
export function useEnglish(): boolean {
  const { locale } = useTranslation(pluginMessages);
  return isEnglishLocale(locale);
}

const EXACT_MESSAGES: Readonly<Record<string, string>> = {
  // Engine status & lifecycle (server/engine.ts, server/cli.ts, server/node.ts, server/registry.ts)
  "正在检查本机指纹引擎。": "Checking local fingerprint engine.",
  "正在检查官方指纹引擎版本。": "Checking official fingerprint engine version.",
  "正在安装并验证指纹引擎。": "Installing and verifying fingerprint engine.",
  "指纹引擎已就绪。": "Fingerprint engine is ready.",
  "当前使用已验证的本机版本。": "Using the verified local version.",
  "指纹检测暂不可用，请稍后重试。": "Fingerprint detection is temporarily unavailable. Please try again later.",
  "本机指纹引擎读取失败。": "Failed to read the local fingerprint engine.",
  "官方版本检查失败。": "Official version check failed.",
  "此版本曾发生运行错误，等待新版本。": "This version previously failed at runtime; waiting for a newer release.",
  "指纹引擎本机自检暂未通过，将自动重试。": "Local fingerprint engine self-test failed; will retry automatically.",
  "指纹引擎安装、校验或自检失败。": "Fingerprint engine installation, verification, or self-test failed.",
  "指纹引擎运行失败，将自动复检。": "Fingerprint engine execution failed; rechecking automatically.",
  "指纹引擎暂不可用，请稍后重试或单独检测能力。":
    "Fingerprint engine is temporarily unavailable. Retry later or run an ability-only check.",
  "指纹引擎尚未安装，请先确认安装。": "Fingerprint engine is not installed yet. Confirm installation to continue.",
  "指纹引擎尚未安装，请在面板中确认安装。":
    "Fingerprint engine is not installed yet. Review and confirm installation in the panel.",
  "未安装指纹引擎，请在面板中确认安装。":
    "Fingerprint engine is not installed. Review and confirm installation in the panel.",
  "未安装指纹引擎，请先确认安装。": "Fingerprint engine is not installed. Confirm installation first.",
  "等待确认安装指纹引擎。": "Waiting for confirmation to install the fingerprint engine.",
  "等待确认下载并安装指纹引擎。": "Waiting for confirmation to download and install the fingerprint engine.",
  "官方已有更新的指纹引擎，请更新插件以获取对应的依赖锁。":
    "A newer official fingerprint engine is available. Update the plugin to get the matching dependency lock.",
  "发现官方指纹引擎新版本，确认后安装。":
    "A new official fingerprint engine version is available. Confirm to install.",
  "发现指纹引擎新版本，确认后安装。":
    "A new fingerprint engine version is available. Confirm to install.",
  "发现指纹引擎更新，确认后安装。":
    "A fingerprint engine update is available. Confirm to install.",
  "指纹引擎需要确认安装。": "Fingerprint engine requires confirmation before installation.",
  "指纹引擎安装已取消。": "Fingerprint engine installation was cancelled.",
  "指纹引擎正在安装中。": "Fingerprint engine installation is already in progress.",
  "请求安装的版本与当前待安装版本不一致。":
    "Requested install version does not match the currently offered version.",
  "请求安装的指纹引擎版本已过期，请刷新后重试。":
    "Requested fingerprint engine version is outdated. Refresh and try again.",
  "未找到可运行指纹引擎的独立 Node.js。":
    "Could not find a standalone Node.js runtime to run the fingerprint engine.",
  "无法运行本地指纹引擎。": "Failed to start the local fingerprint engine.",
  "本地指纹引擎运行超时。": "Local fingerprint engine timed out.",
  "本地指纹引擎异常退出。": "Local fingerprint engine exited unexpectedly.",
  "本地指纹引擎未返回有效 JSON。": "Local fingerprint engine did not return valid JSON.",
  "本地指纹引擎返回协议异常。": "Local fingerprint engine returned an invalid protocol payload.",
  "本地指纹引擎运行失败。": "Local fingerprint engine failed.",
  "本地指纹引擎返回的数据与离线协议不符。":
    "Local fingerprint engine output does not match the offline protocol.",
  "本地指纹 SDK 运行失败。": "Local fingerprint SDK failed.",
  "下载失败": "Download failed.",
  "下载超出大小限制": "Download exceeded the size limit.",
  "依赖完整性校验失败": "Dependency integrity check failed.",
  "依赖名称校验失败": "Dependency name verification failed.",
  "安装服务不可用": "Local install service is unavailable.",
  "需要 npm 11.17.0 或更高版本": "npm 11.17.0 or higher is required.",
  "npm 安装失败": "npm installation failed.",
  "发布信息不匹配": "Release metadata mismatch.",
  "安装包完整性校验失败": "Package integrity verification failed.",
  "依赖来源校验失败": "Dependency origin verification failed.",
  "安装包与官方发布信息不匹配": "Package does not match official release metadata.",

  // Fingerprint & ability notes (server/fingerprint.ts, server/ability.ts, server/history.ts)
  "请按原题独立作答后复测。": "Please retest with independent answers to the original prompts.",
  "序列形态与库内模型回答差异较大，请确认模型独立作答后复测。":
    "Sequence pattern differs markedly from reference models. Confirm isolated answers and retest.",
  "样本不足以评分，请按原题重新采样。":
    "Not enough valid samples to score. Resample with the original prompts.",
  "样本不完整，排名仅供参考，请补齐后复测。":
    "Samples are incomplete; ranking is indicative only. Retest with a full set.",
  "本轮样本或校准信息不足以提供库内置信度。":
    "Samples or calibration data in this round are insufficient to report confidence.",
  "请求模型未知，无法对齐目标。": "Requested model is unknown, so target ranking could not be aligned.",
  "参考库中未找到精确匹配的目标 ID。": "No exact match for the requested model ID was found in the reference library.",
  "本轮首选与目标不同，请在相同配置下独立复测。":
    "Top match differs from the requested model. Retest independently under the same settings.",
  "缺少已确认的同渠道配置，或配置发生变化。本轮不加入基线。":
    "Confirmed same-channel settings are missing or changed. This round is excluded from the baseline.",
  "只用三题均有效的轮次比较。异常样本不计为答错。":
    "Only rounds with all 3 valid answers are compared. Excluded samples are not counted as wrong.",
  "手动样本采用初始阈值。连续两轮比基线均值少答对至少一题时提示疑似退化。":
    "Manual samples use initial thresholds. Possible decline is flagged after two consecutive rounds drop by at least 1 correct answer below baseline.",
  "部分配置缺失，仅与相同渠道、相同已知配置和缺失项的手动样本比较。":
    "Some settings are missing; compared only with manual rounds sharing the same channel, known settings, and missing fields.",
  "本机 Model Pulse 历史读取失败，请检查文件权限和格式。":
    "Failed to read local Model Pulse history. Check file permissions and format.",
  "本机摘要写入失败。请检查目录权限或磁盘空间后重试。":
    "Failed to save local summary. Check directory permissions and disk space, then retry.",
  "本机历史写入失败。本轮结果仅暂存于内存，请检查目录权限和磁盘空间。":
    "Failed to save local history. This result is kept in memory only; check directory permissions and disk space.",

  // Route & configuration warnings (server/route.ts)
  "服务等级未公开，不能从快速模式推断。":
    "Service tier is not exposed and cannot be inferred from fast mode.",
  "源会话未指定推理档。": "Source session did not specify a reasoning effort.",
  "运行时模型或推理档缺失。": "Runtime model or reasoning effort is missing.",
  "源会话未公开模式。": "Source session did not expose its mode.",
  "服务等级值无效。": "Service tier value is invalid.",
  "服务等级与旧版特性值冲突。": "Service tier conflicts with the legacy feature setting.",
  "请求模型缺失。": "Requested model is missing.",
  "请求与运行时配置不一致。": "Requested and runtime settings do not match.",
  "无法确认当前主机和 Agent 配置，请重新打开检测面板。":
    "Could not verify the current host and agent settings. Reopen Model Pulse.",
  "请在可见且未归档的 Agent 中打开 Model Pulse。":
    "Open Model Pulse in a visible, non-archived agent.",

  // Pulse RPC, sampling & validation errors (server/pulse.ts, server/sampler.ts, shared/pulse.ts)
  "请填写简短渠道代号": "Enter a short channel tag.",
  "请至少选择一种检测": "Select at least one check.",
  "请至少选择一种检测。": "Select at least one check.",
  "请粘贴回答或标记异常": "Paste an answer or mark an exclusion.",
  "当前 Agent 已有一轮检测，请继续或取消。":
    "A check is already in progress for this agent. Continue or cancel it first.",
  "本轮已取消、超时或结束，请刷新检测面板。":
    "This round was cancelled, timed out, or already finished. Refresh the panel.",
  "检测到工具调用或权限请求。": "Tool call or permission request detected.",
  "等待回答超时。": "Timed out waiting for a response.",
  "提供方限流。": "Provider rate limit reached.",
  "未取得有效回答。": "No valid response received.",
  "自动检测超时，已停止采样。": "Background check timed out; sampling stopped.",
  "本机进行中的检测过多，请稍后再试。": "Too many checks are running on this host. Try again shortly.",
  "指纹题目协议异常。": "Fingerprint prompt protocol error.",
  "正在清理上一轮采样会话，请稍后再试。": "Cleaning up the previous sampling session. Try again shortly.",
  "无法锁定源主机和模型，请核对 Agent 配置。":
    "Could not lock the source host and model. Check the agent configuration.",
  "本机已有两轮自动检测正在运行或清理，请稍后再试。":
    "Two background checks are already running or cleaning up on this host. Try again shortly.",
  "每题使用独立的新会话，结果仅反映本轮采样，无法验证源会话的模型身份。":
    "Each prompt runs in an isolated new session. Results reflect only these samples and cannot verify the source session's model identity.",
  "源配置存在缺失或冲突，样本与源会话不可直接比较。":
    "Source settings have missing or conflicting fields; samples cannot be directly compared to the source session.",
  "无法重新核对源 Agent 配置，样本不可比。":
    "Could not re-verify source agent settings; samples are not comparable.",
  "上次采样会话清理失败，已停止本轮检测。":
    "Previous sampling session cleanup failed; this round was stopped.",
  "已停止采样，其余题目标为无效。": "Sampling stopped; remaining prompts were marked invalid.",
  "自动检测由后台独立采样，不能手动提交。":
    "Automatic checks run in the background and cannot accept manual submissions.",
  "正在生成检测题目，请稍候。": "Generating check prompts. Please wait.",
  "本轮正在评分，请稍候。": "Scoring this round. Please wait.",
  "题目已更新，请刷新后再提交。": "The prompt has changed. Refresh before submitting.",
  "手动采样。渠道、独立上下文及工具使用由提交者确认，服务等级仅来自源配置。":
    "Manual sampling. Channel, isolated context, and tool restrictions are confirmed by the submitter; service tier reflects source settings only.",
  "检测中源配置发生变化，样本不可比，请重测。":
    "Source settings changed during the check; samples are not comparable. Please retest.",
  "源模型或推理档缺失或冲突，无法安全复现。":
    "Source model or reasoning effort is missing or conflicting and cannot be safely reproduced.",
  "当前提供方未公开可安全限制的采样模式。":
    "This provider does not expose a verifiable restricted sampling mode.",
  "无法读取源会话所属的工作区或项目，请在已有项目中检测或改用手动采样。":
    "Could not read the source session's workspace or project. Run inside a project or use manual sampling.",
  "无法在源项目中创建独立的后台工作区，请改用手动采样。":
    "Could not create an isolated background workspace in the source project. Use manual sampling instead.",
  "无法确认采样工作区的归属、隔离状态或空目录。":
    "Could not verify ownership, isolation, or emptiness of the sampling workspace.",
  "无法创建或核验受限采样会话，请检查提供方支持的模式和配置。":
    "Could not create or verify a restricted sampling session. Check supported provider modes and settings.",
  "采样主机与源会话不一致。": "Sampling host does not match the source session.",
  "无法确认后台采样会话的归属。": "Could not verify ownership of the background sampling session.",
  "无法确认后台采样的受限模式或只读配置。":
    "Could not verify restricted mode or read-only settings for background sampling.",
  "后台采样会话未就绪或仍有其他任务。": "Background sampling session is not ready or still busy.",
  "采样提供方或模型与源会话不一致。": "Sampling provider or model does not match the source session.",
  "采样推理档与源会话不一致。": "Sampling reasoning effort does not match the source session.",
  "采样服务等级与源会话不一致。": "Sampling service tier does not match the source session.",
  "运行时提供方或模型与源会话不一致。": "Runtime provider or model does not match the source session.",
  "运行时受限模式已改变。": "Runtime restricted mode changed.",
  "运行时推理档与源会话不一致。": "Runtime reasoning effort does not match the source session.",
  "采样期间提供方发生变化。": "Provider changed during sampling.",
  "采样触发工具或权限请求。": "Sampling triggered a tool call or permission request.",
  "采样触发了权限请求。": "Sampling triggered a permission request.",
  "采样过程中出现工具调用。": "A tool call occurred during sampling.",
  "采样过程中出现权限请求。": "A permission request occurred during sampling.",
  "采样需要权限。": "Sampling requested permission.",
  "采样会话中出现额外上下文。": "Unexpected extra context appeared in the sampling session.",
  "采样题目被修改或出现其他消息。": "Sampling prompt was altered or unexpected messages appeared.",
  "采样回复缺少对应的题目。": "Sampling reply is missing its matching prompt.",
  "读取采样记录失败。": "Failed to read the sampling transcript.",
  "无法核验完整的单轮采样记录。": "Could not verify a complete single-turn sampling record.",
  "采样记录中的提供方不一致。": "Provider in the sampling transcript did not match.",
  "无法持续核验采样事件。": "Could not continuously verify sampling events.",
  "采样记录已改变或连接中断。": "Sampling transcript changed or the connection dropped.",
  "模型服务返回错误。": "Model service returned an error.",
  "模型服务返回警告或错误。": "Model service returned a warning or error.",
  "模型服务限流或额度不足。": "Model service rate limit or quota exceeded.",
  "模型执行失败。": "Model execution failed.",
  "模型执行被中断。": "Model execution was interrupted.",
  "模型答题超时。": "Model response timed out.",
  "模型回复为空或超过长度限制。": "Model response was empty or exceeded the length limit.",
  "后台采样超时。": "Background sampling timed out.",
  "后台采样已取消。": "Background sampling was cancelled.",
  "后台采样会话出错。": "Background sampling session encountered an error.",
  "后台采样会话清理失败，已保留恢复记录。":
    "Background sampling session cleanup failed; recovery record kept.",
  "无法核对采样会话。": "Could not verify the sampling session.",
  "工作区归档被阻止。": "Workspace archiving was blocked.",

  // Client coordinator / fallback messages
  "后台检测未完成或已过期，请稍后重试。":
    "Background check did not finish or expired. Please try again.",
  "本次后台检测未能启动，请检查指纹引擎状态后重试。":
    "Could not start the background check. Check the fingerprint engine status and try again.",
  "后台检测启动失败，请稍后重试。": "Failed to start background check. Please try again.",
  "取消后台检测失败，请刷新状态后重试。":
    "Failed to cancel background check. Refresh status and try again.",
  "读取模型检测状态失败，请重试。": "Failed to read Model Pulse status. Please try again.",
  "后台检测未能完成，请稍后重试。": "Background check did not complete. Please try again.",
  "本轮后台检测未能产出有效评分结果。": "This background check did not produce a valid score.",
};

function localizePromptSegment(index: string, rest: string): string {
  const trimmed = rest.trim();
  if (trimmed === "与前题重复，已剔除。") {
    return `Prompt #${index} duplicated an earlier prompt and was excluded.`;
  }
  const failedMatch = trimmed.match(/^未通过样本检查（([^）]+)），已剔除。$/);
  if (failedMatch) {
    return `Prompt #${index} failed sample validation (${failedMatch[1]}) and was excluded.`;
  }
  const truncatedMatch = trimmed.match(/^已截断（([^）]+)）。$/);
  if (truncatedMatch) {
    return `Prompt #${index} was truncated (${truncatedMatch[1]}).`;
  }
  const parsedMatch = trimmed.match(/^解析到\s*([^\s]+)\s*个数字，回答不完整。$/);
  if (parsedMatch) {
    return `Prompt #${index} parsed ${parsedMatch[1]} numbers and is incomplete.`;
  }
  if (trimmed === "包含额外或异常数字。") {
    return `Prompt #${index} contained extra or malformed numbers.`;
  }
  if (trimmed === "使用了工具，已剔除。") {
    return `Prompt #${index} used a tool and was excluded.`;
  }
  if (trimmed === "回答无效，已剔除。") {
    return `Prompt #${index} had an invalid answer and was excluded.`;
  }
  if (trimmed === "遭遇限流，已剔除。") {
    return `Prompt #${index} hit a rate limit and was excluded.`;
  }
  if (trimmed === "等待超时，已剔除。") {
    return `Prompt #${index} timed out and was excluded.`;
  }
  const translatedRest = localizeSegment(trimmed);
  if (translatedRest !== trimmed) {
    return `Prompt #${index}: ${translatedRest}`;
  }
  return `Prompt #${index}: ${trimmed}`;
}

function localizeSegment(segment: string): string {
  const trimmed = segment.trim();
  if (!trimmed || !CJK_RE.test(trimmed)) return trimmed;

  const exact = EXACT_MESSAGES[trimmed];
  if (exact) return exact;

  // Dynamic prompt-prefixed notes (server/fingerprint.ts & server/pulse.ts)
  const promptMatch = trimmed.match(/^第\s*(\d+)\s*题\s*(.+)$/);
  if (promptMatch) {
    return localizePromptSegment(promptMatch[1], promptMatch[2]);
  }

  // Dynamic ability baseline progress (server/ability.ts)
  const baselineMatch = trimmed.match(
    /^同配置基线已采集\s*(\d+)\s*\/\s*(\d+)\s*轮，后续完整轮次用于比较。$/,
  );
  if (baselineMatch) {
    return `Baseline for this config has ${baselineMatch[1]} / ${baselineMatch[2]} rounds; subsequent complete rounds will be compared.`;
  }

  // Dynamic route warnings (server/route.ts)
  const missingModeMatch = trimmed.match(/^源会话模式缺失，无法核对运行时模式\s*(.+)。$/);
  if (missingModeMatch) {
    return `Source session mode is missing; cannot verify runtime mode ${missingModeMatch[1]}.`;
  }
  const effortMatch = trimmed.match(/^生效推理档为\s*(.+)，与请求或运行时记录无法对齐。$/);
  if (effortMatch) {
    return `Effective reasoning effort is ${effortMatch[1]}, which does not match requested or runtime metadata.`;
  }

  // Dynamic engine install / update prompts mentioning versions or confirmation
  const versionedInstall = trimmed.match(
    /CLI\s*([0-9][0-9A-Za-z._-]*).*SDK\s*([0-9][0-9A-Za-z._-]*)/i,
  );
  if (versionedInstall && /安装|下载|确认|新版本|更新/.test(trimmed)) {
    return `Fingerprint engine (CLI ${versionedInstall[1]}, SDK ${versionedInstall[2]}) is ready to install after confirmation.`;
  }
  if (/确认.*(?:下载|安装)|(?:下载|安装).*确认/.test(trimmed) && /引擎|指纹/.test(trimmed)) {
    return "Fingerprint engine requires confirmation before downloading and installing.";
  }
  if (/未安装|尚未安装/.test(trimmed) && /引擎|指纹/.test(trimmed)) {
    return "Fingerprint engine is not installed yet. Confirm installation in the panel.";
  }
  if (/正在(?:下载|安装)/.test(trimmed) && /引擎|指纹/.test(trimmed)) {
    return "Installing and verifying fingerprint engine.";
  }

  return trimmed;
}

/**
 * Translates known Chinese server/client messages into clear English when english=true,
 * while preserving unknown data, model IDs, channel tags, and non-Chinese messages intact.
 */
export function localizeMessage(message: string, english: boolean): string {
  if (!english || !message || !CJK_RE.test(message)) return message;
  const trimmed = message.trim();
  const exact = EXACT_MESSAGES[trimmed];
  if (exact) return exact;

  // Split multi-sentence Chinese messages on sentence periods before running fallback patterns
  // so generic single-sentence matchers cannot swallow trailing diagnostic sentences.
  const parts = trimmed
    .split(/(?<=。)\s*|\n+/)
    .map((part) => part.trim())
    .filter(Boolean);
  if (parts.length > 1) {
    return parts.map((part) => localizeSegment(part)).join(" ");
  }

  return localizeSegment(trimmed);
}
