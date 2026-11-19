**Is the new and changed code correct line by line?**

- Conditions: inverted or off-by-one comparisons, `&&` vs `||`, the wrong variable in a copy-pasted block, a check on one object and a use of another.
- Every branch of new code: early returns that skip required cleanup or state updates, missing `else` paths, switch cases that fall through or miss an enum value.
- Changed function contracts: if a function's meaning, return value, units or preconditions changed, read every caller (grep for it) and check each still holds up its end.
- Moved or duplicated code: a call moved under a guard while the old unguarded call stays, state updated in one copy but not the other.
- Values: units and scales (database units vs microns, ps vs ns), signedness, the right one of two similar fields.
