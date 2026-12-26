Owner: const total = items.reduce((a, b) => a + b.price);

Code reviewer: Bug: reduce has no initial value, so the first element becomes the accumulator and total is an object plus numbers. It also throws on an empty array. Fix: reduce((a, b) => a + b.price, 0).
