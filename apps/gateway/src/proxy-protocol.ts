/**
 * The client protocols of the hot path (card 4.9): reading an OpenAI, Anthropic, Responses or
 * Gemini request body into the canonical request, and encoding a canonical answer back as JSON.
 */
import {
  AnthropicMessagesRequest,
  type CanonicalRequest,
  type CanonicalResponse,
  GeminiGenerateContentRequest,
  type InboundApi,
  OpenAIChatCompletionRequest,
  ResponsesRequest,
} from '@dirouter/contracts';
import { type Logger, ValidationError } from '@dirouter/shared';
import {
  anthropicRequestToCanonical,
  canonicalToAnthropicResponse,
  canonicalToGeminiResponse,
  canonicalToOpenAIResponse,
  canonicalToResponsesResponse,
  geminiRequestToCanonical,
  openAIRequestToCanonical,
  responsesRequestToCanonical,
} from '@dirouter/translator';

/** Reads the request body of an inbound API into the canonical request; a bad body is a 400. */
export function parseInbound(api: InboundApi, body: unknown, logger: Logger): CanonicalRequest {
  const onDrop = (field: string, reason: string) => {
    logger.debug({ field, reason }, 'field dropped in translation');
  };
  if (api === 'gemini.generate') {
    const parsed = GeminiGenerateContentRequest.safeParse(body);
    if (!parsed.success) throw validationError(parsed.error);
    return geminiRequestToCanonical(parsed.data, {
      onDrop,
      ...(typeof (body as { model?: unknown }).model === 'string'
        ? { model: (body as { model: string }).model }
        : {}),
    });
  }
  if (api === 'openai.responses') {
    const parsed = ResponsesRequest.safeParse(body);
    if (!parsed.success) throw validationError(parsed.error);
    return responsesRequestToCanonical(parsed.data, { onDrop });
  }
  const schema = api === 'openai.chat' ? OpenAIChatCompletionRequest : AnthropicMessagesRequest;
  const parsed = schema.safeParse(body);
  if (!parsed.success) throw validationError(parsed.error);
  return api === 'openai.chat'
    ? openAIRequestToCanonical(parsed.data as OpenAIChatCompletionRequest, { onDrop })
    : anthropicRequestToCanonical(parsed.data as AnthropicMessagesRequest, { onDrop });
}

function validationError(error: {
  issues: { path: PropertyKey[]; message: string }[];
}): ValidationError {
  return new ValidationError(
    error.issues
      .slice(0, 20)
      .map((i) => ({ path: i.path.map(String).join('.') || '(body)', message: i.message })),
  );
}

/** JSON response in the shape of the inbound API. */
export function encodeResponse(
  api: InboundApi,
  response: CanonicalResponse,
  model: string,
  /** The request's tools: Responses clients get their coding-tool calls back (card 31.2). */
  tools?: CanonicalRequest['tools'],
): unknown {
  switch (api) {
    case 'gemini.generate':
      return canonicalToGeminiResponse(response, { model });
    case 'openai.responses':
      return canonicalToResponsesResponse(response, { model, tools });
    case 'anthropic.messages':
      return canonicalToAnthropicResponse(response, { model });
    default:
      return canonicalToOpenAIResponse(response, { model });
  }
}
