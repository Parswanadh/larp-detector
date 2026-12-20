// Strict JSON schemas for claim extraction / verification (OpenAI structured outputs).
// additionalProperties:false and every property required, per contract.

export const EXTRACT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['claims'],
  properties: {
    claims: {
      type: 'array',
      maxItems: 12,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['text', 'quote', 'type'],
        properties: {
          text: { type: 'string' },
          quote: { type: 'string' },
          type: { type: 'string', enum: ['world_fact', 'metric', 'scenario_fact'] },
        },
      },
    },
  },
};

export const VERIFY_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['verdict', 'confidence', 'correction', 'rationale'],
  properties: {
    verdict: { type: 'string', enum: ['supported', 'contradicted', 'implausible', 'unverifiable'] },
    confidence: { type: 'number', minimum: 0, maximum: 1 },
    correction: { type: 'string' },
    rationale: { type: 'string' },
  },
};

export const EXTRACT_SCHEMA_NAME = 'claim_extraction';
export const VERIFY_SCHEMA_NAME = 'claim_verification';

// Merged extract-and-judge: extraction + first-pass verdict in ONE call.
export const MERGED_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['claims'],
  properties: {
    claims: {
      type: 'array',
      maxItems: 6,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['text', 'quote', 'type', 'verdict', 'confidence', 'correction', 'rationale'],
        properties: {
          text: { type: 'string' },
          quote: { type: 'string' },
          type: { type: 'string', enum: ['world_fact', 'metric', 'scenario_fact'] },
          verdict: { type: 'string', enum: ['supported', 'contradicted', 'implausible', 'unverifiable'] },
          confidence: { type: 'number', minimum: 0, maximum: 1 },
          correction: { type: 'string' },
          rationale: { type: 'string' },
        },
      },
    },
  },
};

export const MERGED_SCHEMA_NAME = 'claim_extract_judge';
