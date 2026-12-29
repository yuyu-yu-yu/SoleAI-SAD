// Only a profile-inferred, empty brand scope may trigger one visual retry.
// Caller must use the original user filters without dropping exclusions or the budget.
export function retryVisualForInferredBrand(
  explicit: Record<string, unknown>,
  scoped: Record<string, unknown>,
  count: number,
): boolean {
  const supplied = (value: unknown) =>
    Array.isArray(value) ? value.length > 0 : Boolean(value);
  return (
    count === 0 &&
    scoped.strictBrandScope === true &&
    !!scoped.brand &&
    ![
      explicit.brand,
      explicit.brandsInclude,
      explicit.brandsExclude,
      explicit.strictBrandScope,
    ].some(supplied)
  );
}
