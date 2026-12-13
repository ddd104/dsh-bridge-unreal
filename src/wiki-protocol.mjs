import {z} from 'zod';
import {projectHandleSchema} from './knowledge-protocol.mjs';

export const wikiTopics=Object.freeze(['overview','cpp','blueprints','levels','assets','design','rules','team']);
const topic=z.enum(wikiTopics);
const slug=z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).max(64);
const bindingVersion=z.number().int().nonnegative();
const scope=z.object({projectHandle:projectHandleSchema,bindingVersion}).strict();
const selection={
  topics:z.array(topic).min(1).max(wikiTopics.length).optional(),
  focus:z.string().trim().max(250).optional(),
  sourcePaths:z.array(z.string().trim().min(1).max(512)).max(12).optional(),
  assetPaths:z.array(z.string().trim().min(1).max(512)).max(8).optional(),
};

export const wikiCollectSchema=scope.partial().extend(selection);

const wikiDraftPage=z.object({
  slug,topic,
  title:z.string().trim().min(1).max(120).regex(/^[^\p{Cc}\p{Zl}\p{Zp}]+$/u),
  body:z.string().trim().min(1),
  evidenceIds:z.array(z.string().regex(/^e[1-9][0-9]{0,3}$/)).min(1).max(24),
  aliases:z.array(z.string().trim().min(1).max(80).regex(/^[^\p{Cc}\p{Zl}\p{Zp}]+$/u)).max(12).optional(),
}).strict();
export const wikiDraftPagesSchema=z.array(wikiDraftPage).min(1).max(12);
export const wikiArchitecturePagesSchema=z.array(wikiDraftPage.extend({
  evidenceIds:z.array(z.string().regex(/^e[1-9][0-9]{0,5}$/)).min(1),
  summary:z.string().optional(),
})).min(1).max(12);
export const wikiStageSchema=z.object({
  evidenceId:z.string().uuid(),
  pages:z.array(wikiDraftPage.extend({body:wikiDraftPage.shape.body.max(8000)})).min(1).max(12),
}).strict();

export const wikiReviewSchema=scope;
export const wikiPublishSchema=scope.extend({draftId:z.string().uuid(),slug});
export const wikiModelsSchema=scope;
export const wikiGenerateSchema=scope.extend({...selection,mode:z.enum(['architecture','focused']).optional(),incremental:z.boolean().optional(),modelId:z.string().min(1).max(128),requestId:z.string().uuid()});
export const wikiStatusSchema=scope.extend({jobId:z.string().uuid().optional()});
export const wikiCancelSchema=scope.extend({jobId:z.string().uuid()});
