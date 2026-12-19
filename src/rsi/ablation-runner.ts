/**
 * v2.5.2 · 轻量级 RSI 消融裁决原语（无多余 CLI 封装，按需在测试或研究脚本中直接调用）。
 */
export interface AblationArmConfig {
  id: string;
  label: string;
  description: string;
  features: Record<string, boolean | number | string>;
}

export interface AblationArmObservation {
  armId: string;
  label: string;
  status: "ok" | "error";
  error?: string;
  benchScore: number;
  heldoutScore: number;
  regressionRate: number;
  llmCalls: number;
  estimatedCostUsd: number;
  durationMs: number;
}

export interface AblationVerdict {
  armId: string;
  baselineId: string;
  heldoutDelta: number;
  costDeltaUsd: number;
  roiPerDollar: number | "DOMINANT" | null;
  recommendation: "KEEP" | "PRUNE" | "BORDERLINE" | "ERROR";
  rationale: string;
}

export interface AblationReport {
  generatedAt: string;
  baselineId: string;
  observations: AblationArmObservation[];
  verdicts: AblationVerdict[];
  markdown: string;
}

export const DEFAULT_RSI_ABLATION_ARMS: readonly AblationArmConfig[] = [
  {
    id: "baseline-minimal",
    label: "Baseline (BM25 + Diagnose + Single Pool)",
    description: "纯 BM25 + 固定两段式 Diagnose + 单池 Pareto，最低维护成本基线",
    features: { hybridRecall: false, bandit: false, islands: 1 },
  },
  {
    id: "arm-hybrid-recall",
    label: "+ Hybrid Vector Recall",
    description: "在基线上仅开启 BM25 + 异步向量混合召回",
    features: { hybridRecall: true, bandit: false, islands: 1 },
  },
  {
    id: "arm-ucb1-bandit",
    label: "+ UCB1 Strategy Bandit",
    description: "在基线上仅开启 diagnose/direct/crossover 三臂 UCB1 Bandit",
    features: { hybridRecall: false, bandit: true, islands: 1 },
  },
  {
    id: "arm-multi-island",
    label: "+ Multi-Island MAP-Elites",
    description: "在基线上仅开启多岛 MAP-Elites 与周期迁移（islands=4）",
    features: { hybridRecall: false, bandit: false, islands: 4 },
  },
  {
    id: "arm-full-v252",
    label: "Full v2.5.2 Stack",
    description: "开启全部特性，检验叠加协同效应或过度设计负收益",
    features: { hybridRecall: true, bandit: true, islands: 4 },
  },
];

export interface AblationRunOptions {
  minHeldoutLift?: number;
  maxRegressionRate?: number;
}

function assertFiniteMetric(name: string, val: number): number {
  if (!Number.isFinite(val)) {
    throw new Error(`ablation metric ${name} must be finite, got ${String(val)}`);
  }
  return val;
}

export async function runAblationMatrix(
  arms: readonly AblationArmConfig[],
  evaluator: (
    arm: AblationArmConfig,
  ) => Promise<Omit<AblationArmObservation, "armId" | "label" | "status" | "error">>,
  options: AblationRunOptions = {},
): Promise<AblationReport> {
  if (arms.length === 0) {
    throw new Error("runAblationMatrix requires at least one arm (baseline first)");
  }
  const seenIds = new Set<string>();
  for (const arm of arms) {
    if (!arm.id.trim()) throw new Error("ablation arm id must be non-empty");
    if (seenIds.has(arm.id)) throw new Error(`duplicate ablation arm id: ${arm.id}`);
    seenIds.add(arm.id);
  }

  const minLift = options.minHeldoutLift ?? 0.03;
  const maxRegression = options.maxRegressionRate ?? 0.05;

  const observations: AblationArmObservation[] = [];
  for (const arm of arms) {
    try {
      const m = await evaluator(arm);
      observations.push({
        armId: arm.id,
        label: arm.label,
        status: "ok",
        benchScore: assertFiniteMetric("benchScore", m.benchScore),
        heldoutScore: assertFiniteMetric("heldoutScore", m.heldoutScore),
        regressionRate: assertFiniteMetric("regressionRate", m.regressionRate),
        llmCalls: assertFiniteMetric("llmCalls", m.llmCalls),
        estimatedCostUsd: assertFiniteMetric("estimatedCostUsd", m.estimatedCostUsd),
        durationMs: assertFiniteMetric("durationMs", m.durationMs),
      });
    } catch (err) {
      observations.push({
        armId: arm.id,
        label: arm.label,
        status: "error",
        error: (err as Error).message,
        benchScore: 0,
        heldoutScore: 0,
        regressionRate: 1,
        llmCalls: 0,
        estimatedCostUsd: 0,
        durationMs: 0,
      });
    }
  }

  const baseline = observations[0]!;
  if (baseline.status === "error") {
    throw new Error(`baseline arm '${baseline.armId}' failed: ${baseline.error ?? "unknown error"}`);
  }

  const verdicts: AblationVerdict[] = [];
  for (const obs of observations.slice(1)) {
    if (obs.status === "error") {
      verdicts.push({
        armId: obs.armId,
        baselineId: baseline.armId,
        heldoutDelta: 0,
        costDeltaUsd: 0,
        roiPerDollar: null,
        recommendation: "ERROR",
        rationale: `实验臂执行失败：${obs.error ?? "unknown error"}`,
      });
      continue;
    }

    const heldoutDelta = Number((obs.heldoutScore - baseline.heldoutScore).toFixed(4));
    const costDeltaUsd = Number((obs.estimatedCostUsd - baseline.estimatedCostUsd).toFixed(6));
    const roiPerDollar: number | "DOMINANT" | null =
      heldoutDelta > 0 && costDeltaUsd <= 0
        ? "DOMINANT"
        : costDeltaUsd > 0
          ? Number((heldoutDelta / costDeltaUsd).toFixed(2))
          : null;

    let recommendation: AblationVerdict["recommendation"];
    let rationale: string;

    if (obs.regressionRate > maxRegression) {
      recommendation = "PRUNE";
      rationale = `held-out 回归率 ${(obs.regressionRate * 100).toFixed(1)}% 超出上限 ${(maxRegression * 100).toFixed(1)}%`;
    } else if (heldoutDelta >= minLift) {
      recommendation = "KEEP";
      rationale =
        roiPerDollar === "DOMINANT"
          ? `held-out 提升 +${(heldoutDelta * 100).toFixed(1)}% 且成本不升反降（DOMINANT 优胜）`
          : `held-out 提升 +${(heldoutDelta * 100).toFixed(1)}% 达到保留门槛（≥+${(minLift * 100).toFixed(1)}%）`;
    } else if (heldoutDelta > 0 && costDeltaUsd <= 0.01) {
      recommendation = "BORDERLINE";
      rationale = `正向微幅提升 +${(heldoutDelta * 100).toFixed(1)}% 且额外成本极低，建议扩大样本复测`;
    } else {
      recommendation = "PRUNE";
      rationale = `held-out 净收益 ${(heldoutDelta * 100).toFixed(1)}% 低于门槛，建议默认关闭或裁撤`;
    }

    verdicts.push({
      armId: obs.armId,
      baselineId: baseline.armId,
      heldoutDelta,
      costDeltaUsd,
      roiPerDollar,
      recommendation,
      rationale,
    });
  }

  const lines: string[] = [
    "# RSI 消融实验报告（Ablation Report）",
    "",
    `- **基线组**：\`${baseline.armId}\`（held-out = ${(baseline.heldoutScore * 100).toFixed(1)}%，cost = $${baseline.estimatedCostUsd.toFixed(4)}）`,
    `- **保留门槛**：held-out 净提升 ≥ +${(minLift * 100).toFixed(1)}%，回归率 ≤ ${(maxRegression * 100).toFixed(1)}%`,
    "",
    "| 实验组 | Bench | Held-out | Δ Held-out | 回归率 | LLM 调用 | 估算成本 | 裁决 |",
    "|---|---:|---:|---:|---:|---:|---:|---|",
  ];

  const verdictByArm = new Map(verdicts.map((v) => [v.armId, v]));
  for (const obs of observations) {
    const v = verdictByArm.get(obs.armId);
    if (obs.status === "error") {
      lines.push(`| ${obs.label} | ERR | ERR | — | — | 0 | $0.0000 | **ERROR** |`);
      continue;
    }
    const deltaStr = v
      ? `${v.heldoutDelta >= 0 ? "+" : ""}${(v.heldoutDelta * 100).toFixed(1)}%`
      : "BASE";
    const recStr = v ? `**${v.recommendation}**` : "BASELINE";
    lines.push(
      `| ${obs.label} | ${(obs.benchScore * 100).toFixed(1)}% | ${(obs.heldoutScore * 100).toFixed(1)}% | ${deltaStr} | ${(obs.regressionRate * 100).toFixed(1)}% | ${obs.llmCalls} | $${obs.estimatedCostUsd.toFixed(4)} | ${recStr} |`,
    );
  }

  return {
    generatedAt: new Date().toISOString(),
    baselineId: baseline.armId,
    observations,
    verdicts,
    markdown: lines.join("\n"),
  };
}
