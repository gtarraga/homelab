set -euo pipefail
umask 077
ulimit -c 0
grep -qE ' /source ext4 ro[, ]' /proc/mounts
for key in /source/{auth-secret,encryption}.key; do
  [[ -f "$key" && ! -L "$key" && -s "$key" && $(stat -c '%a:%u:%g' "$key") == 600:1000:1000 ]]
done
tar --numeric-owner --acls --xattrs --format=pax -C /source -cf - . 2>/dev/null |
  age -R /recipient/public > /output/archive.age
