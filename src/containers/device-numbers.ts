/** Splits the number that the kernel gives a device file into its major and minor number. */
export function linuxDeviceNumbers(value: number): Readonly<{ major: number; minor: number }> {
  const device = BigInt(value);
  return {
    major: Number(((device >> 8n) & 0xfffn) | ((device >> 32n) & 0xfffff000n)),
    minor: Number((device & 0xffn) | ((device >> 12n) & 0xffffff00n)),
  };
}
