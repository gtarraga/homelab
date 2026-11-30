data "tailscale_devices" "nameservers" {
  filter {
    name   = "tags"
    values = [var.tailscale_nameserver_tag]
  }
}

locals {
  nameserver_device = one(data.tailscale_devices.nameservers.devices)
  nameserver_ipv4 = one([
    for address in local.nameserver_device.addresses : address
    if startswith(address, "100.")
  ])
}

resource "tailscale_dns_split_nameservers" "stoneforge" {
  domain      = var.root_domain
  nameservers = [local.nameserver_ipv4]
}

# Route this hostname only; the public site and the rest of gtarraga.com keep public DNS.
resource "tailscale_dns_split_nameservers" "wishlist" {
  domain      = "wishlist.gtarraga.com"
  nameservers = [local.nameserver_ipv4]
}
