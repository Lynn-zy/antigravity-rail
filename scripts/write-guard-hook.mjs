import { recordTriggerEvent } from './stats.mjs';
import { runHookCli } from './transcript.mjs';
import { handlePostToolUse, handlePreInvocation } from './write-guard-core.mjs';

const mode = process.argv[2];

runHookCli((payload) => {
  if (mode === 'post-tool-use') {
    const result = handlePostToolUse(payload);
    if (result.oversize) {
      recordTriggerEvent('write_oversize');
    }
    return {};
  }

  if (mode === 'pre-invocation') {
    const output = handlePreInvocation(payload);
    if (Array.isArray(output.injectSteps) && output.injectSteps.length > 0) {
      recordTriggerEvent('write_reminder');
    }
    return output;
  }

  return {};
});
