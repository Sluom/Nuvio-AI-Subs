'use strict';

// Preserve the original CommonJS entry point and its cache lifetime.
require('./translation-engine').initScheduler(module, require);
