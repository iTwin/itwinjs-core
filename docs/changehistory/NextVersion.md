---
publish: false
---
# NextVersion

- [NextVersion](#nextversion)
  - [Backend](#backend)
    - [Channel checks after `makeChannelRoot`](#channel-checks-after-makechannelroot)

## Backend

### Channel checks after `makeChannelRoot`

[ChannelControl.makeChannelRoot]($backend) now takes effect immediately in the session that calls it. Previously, a model that had already been written to stayed writable for the rest of the session after it was moved into a channel that is not allowed, and the write was only rejected once the iModel was reopened. Such writes are now rejected with a channel constraint error straight away.

If your application makes an existing element a channel root and then keeps editing the models below it, call [ChannelControl.addAllowedChannel]($backend) with the new channel key first.
