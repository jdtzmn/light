// Test extension: a UI ticker like a footer or status line, busy a little every 20 ms. It never stalls the loop
// itself; after the process is frozen and resumed it is the first code a sample would land in.
export default function ticker() {
  setInterval(() => {
    const end = Date.now() + 15;
    while (Date.now() < end);
  }, 20);
}
