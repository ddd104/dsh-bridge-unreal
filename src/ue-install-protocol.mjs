import {z} from 'zod';

export const ueProjectSchema=z.object({projectPath:z.string().trim().min(1).max(4096)}).strict();
export const ueInstallSchema=z.object({planId:z.string().uuid()}).strict();
export const ueCancelSchema=z.object({jobId:z.string().uuid()}).strict();
