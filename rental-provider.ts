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
export type Offer = {
  id: number;
  reliability: number;
  networkMbps: number;
  hourly: number;
  diskHourly: number;
  trafficRate: number;
  download: number;
};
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
