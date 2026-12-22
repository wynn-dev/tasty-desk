// Test hooks: present only when the build defines __TD_TEST_HOOKS__ (TD_TEST_HOOKS=1).
// In a release build this is the constant false and every branch on it is dead code.
export const TEST_HOOKS: boolean = typeof __TD_TEST_HOOKS__ !== 'undefined' && __TD_TEST_HOOKS__ === true
