import { toRuntimeErrorResponse } from '../shared/errors';
import type { RuntimeResponse } from '../shared/types/messages';
import { validateRuntimeRequest } from '../shared/validation/runtime-schemas';
import {
  FORBIDDEN_RESPONSE,
  isTrustedSender,
  type ServiceContext,
} from './services/page-scope';
import { dispatchRuntimeRequest } from './services/route-dispatch';
import {
  clearStudyTabThrottle,
  resetStudyTabThrottleForTest,
} from './services/study-service';
import {
  classifySender,
  isTrustedExtensionSurface,
  resolveAuthoritativePageUrl,
} from './trust';

export { isTrustedExtensionSurface, resolveAuthoritativePageUrl };
export {
  clearStudyTabThrottle as clearRouterTabState,
  resetStudyTabThrottleForTest as resetRouterStateForTest,
};

export async function handleRuntimeMessage(
  rawMessage: unknown,
  sender?: chrome.runtime.MessageSender,
): Promise<RuntimeResponse> {
  try {
    const validated = validateRuntimeRequest(rawMessage);
    if (!validated.ok) {
      return { ok: false, error: validated.error, code: validated.code };
    }

    const ctx = classifySender(sender);
    if (ctx.kind === 'untrusted') {
      return FORBIDDEN_RESPONSE;
    }

    const scope: ServiceContext = {
      ctx,
      sender,
      isTrusted: isTrustedSender(ctx),
    };

    return await dispatchRuntimeRequest(validated.value, scope);
  } catch (err) {
    return toRuntimeErrorResponse(err);
  }
}
