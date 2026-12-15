import { z } from "zod";
import type { GpuModel } from "./teraferma.ts";

export const providerSchema = z.enum(["teraferma", "vast"]);
export type RentalProviderId = z.infer<typeof providerSchema>;
export const defaultProvider = "teraferma";
export const providerProfiles = {
  teraferma: {
    name: "Тераферма", currency: "RUB",
    dashboard: "https://teraferma.io/kabinet/#servers", tokenSettings: "https://teraferma.io/kabinet/#settings",
  },
  vast: {
    name: "Vast.ai", currency: "USD",
    dashboard: "https://cloud.vast.ai/instances/", tokenSettings: "https://cloud.vast.ai/manage-keys/?tab=api-keys",
  },
} as const;

export const rentalPlanSchema = z.object({
  workMinutes: z.number().int().positive(),
  setupMinutes: z.number().int().nonnegative(),
  sessionsPerWeek: z.number().int().positive(),
  usdRub: z.number().positive().optional(),
  hostPremiumPct: z.number().int().min(0).max(100).optional(),
  stopAfterPlan: z.boolean().optional(),
  maxRentalRub: z.number().positive().optional(),
});
export type RentalPlan = z.infer<typeof rentalPlanSchema>;
export const defaultRentalPlan: RentalPlan = { workMinutes: 240, setupMinutes: 0, sessionsPerWeek: 5 };
export const defaultUsdRub = 100;

export type SshEndpoint = { host: string; user: "root"; port: number };
export type Instance = {
  id: number;
  status: string;
  gpu?: string | null;
  gpu_count?: number | null;
  template?: string;
  label?: string | null;
  created_at?: string | null;
  workspace_ready?: boolean;
  note?: string | null;
  stage_note?: string | null;
  error?: string | null;
  billing?: boolean;
  billing_since?: string | null;
  specs?: { net_down_mbps?: number | null } | null;
  hourly?: number | null;
  cost?: number | null;
  traffic?: number | null;
  access?: { ssh: SshEndpoint | null } | null;
};
// Optional measurements must not invalidate an otherwise usable catalog row.
export const metric = z.number().positive().optional().catch(undefined);
export const hostSpecsSchema = z.object({
  vramGiB: z.number().positive(), memoryGBs: metric, pcieGBs: metric, ramGiB: metric,
  powerW: metric, cpuCores: metric, cpuGHz: metric, diskMBs: metric,
});
export type Offer = {
  id: number;
  specs: z.infer<typeof hostSpecsSchema>;
  reliability: number;
  networkMbps: number;
  hourly: number;
  diskHourly: number;
  trafficRate: number;
  download: number;
};

export const sessionCost = (offer: Offer, hours: number) => offer.hourly * hours + offer.download;

export function spendingLimit(plan: RentalPlan, provider: RentalProviderId) {
  if (plan.maxRentalRub === undefined) return Infinity;
  return plan.maxRentalRub / (provider === "vast" ? plan.usdRub ?? defaultUsdRub : 1);
}

// Compare like GPUs in coarse bands. Tiny differences in reported clocks,
// reserved VRAM or bandwidth should not outweigh the rest of the machine.
function hostPriority({ specs: s, networkMbps, reliability }: Offer) {
  return [
    Math.round(s.vramGiB * 4), Number(reliability >= 0.98),
    Math.round((s.memoryGBs ?? 0) / 25), Math.round((s.ramGiB ?? 0) / 4),
    Math.round(s.pcieGBs ?? 0), Math.round((s.powerW ?? 0) / 25),
    Math.floor(reliability * 100),
    Math.floor(s.cpuCores ?? 0), Math.round((s.cpuGHz ?? 0) * 10),
    Math.round((s.diskMBs ?? 0) / 100), Math.floor(networkMbps / 250),
  ];
}

// Providers also serve price-only callers (e.g. isolated benchmarks).
export function offersByCost(offers: Offer[], hours: number) {
  return offers.sort((a, b) => sessionCost(a, hours) - sessionCost(b, hours)
    || b.networkMbps - a.networkMbps || b.reliability - a.reliability || a.id - b.id);
}

export function selectHosts(offers: Offer[], hours: number, premiumPct = 0, balance = Infinity) {
  // Cap the whole shortlist once, so a failed booking cannot compound the premium.
  const minimum = offers.reduce((cost, offer) => Math.min(cost, sessionCost(offer, hours)), Infinity);
  const ceiling = Math.max(minimum, Math.min(minimum * (1 + premiumPct / 100), balance));
  const candidates = offers.filter(offer => sessionCost(offer, hours) <= ceiling + 1e-9);
  const ranked = candidates.map(offer => ({ offer, priority: hostPriority(offer) }));
  ranked.sort((a, b) => {
    for (let i = 0; i < a.priority.length; i++) {
      if (a.priority[i] !== b.priority[i]) return b.priority[i] - a.priority[i];
    }
    return sessionCost(a.offer, hours) - sessionCost(b.offer, hours)
      || b.offer.networkMbps - a.offer.networkMbps || b.offer.reliability - a.offer.reliability
      || a.offer.id - b.offer.id;
  });
  return { minimum, ceiling, ranked: ranked.map(item => item.offer) };
}
export type RentalCharges = { totalAmount: number; rentalAmount: number | null; trafficAmount: number | null };
export type RentalProvider = {
  account(): Promise<{ verified: boolean; sshKeySet?: boolean; balance: number }>;
  charges?(id: number, from: number, to: number): Promise<RentalCharges | null>;
  verifySshKey?(): Promise<boolean>;
  list(label?: string): Promise<Instance[]>;
  compatibleOffers(gpu: GpuModel, disk: number, minMbps: number, downloadGb: number, billedHours?: number): Promise<Offer[]>;
  start(offerId: number, disk: number, restore: boolean, label: string): Promise<number>;
  get(id: number, label?: string): Promise<Instance>;
  stop(id: number, save: boolean, label?: string): Promise<void>;
};

export class RentalProviderError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }

  get offerUnavailable() { return false; }
}
