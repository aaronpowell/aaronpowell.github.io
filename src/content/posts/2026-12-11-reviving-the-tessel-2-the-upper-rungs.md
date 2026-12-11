+++
title = "Reviving the Tessel 2 - The Upper Rungs"
date = 2026-12-11T10:30:00+11:00
description = "The final OpenWrt hops exposed a pinmux binding change, a startup race, a stricter spidev driver, and a shared reset that made intact flash look erased."
draft = false
tags = ["iot", "tessel", "ai"]
tracking_area = "javascript"
tracking_id = ""
series = "tessel-revival"
series_title = "The Upper Rungs"
+++

The [last post]({{< ref "/posts/2026-09-08-reviving-the-tessel-2-the-middle-rungs.md" >}}) left the Tessel 2 running OpenWrt 19.07. The bridge worked, the firmware partition split correctly, and the flash command was finally doing more than announcing a successful transfer.

Next came the upper half of the ladder: 21.02, 22.03, 23.05, 24.10, and 25.12. This takes the kernel from 4.14 through 5.4, 5.10, 5.15, 6.6, and finally 6.12.

We had predictions about where that would hurt. Some were right but early. Some never happened. And the nastiest failure made a perfectly readable flash chip look as though every byte had been erased.

## 21.02: the expected rewrite gets smaller

The first 5.x kernel looked like a natural boundary for a bigger rewrite. Would generic `spidev` finally stop binding? Would the old sysfs GPIO interface disappear, forcing a port to libgpiod?

Checking the actual 21.02 source made the job smaller. Kernel 5.4 still warned about the generic `spidev` device-tree compatible, but created the device anyway. OpenWrt still enabled `CONFIG_GPIO_SYSFS=y`, and the GPIO bank still started at zero. The firmware-split configuration that needed restoring on 19.07 was already enabled.

So we carried the CS1 pinmux patch into the 5.4 patch directory and tried the image.

Linux booted. The bridge did not.

This time `spid` failed while exporting its handshake GPIOs:

```text
GPIO export write: Invalid argument
rt2880-pinmux: pin 2 is not set to gpio mux
```

The GPIO interface existed. The numbers were still correct. The pins simply had not been put into GPIO mode.

The MT7620 calls the group containing pins 1 and 2 `"i2c"`. Tessel uses those pins for the coprocessor SYNC and IRQ lines instead, so our device tree already requested GPIO mode. But it requested it using the old Ralink-specific properties.

At this kernel boundary, the pinctrl driver had switched from its own device-tree parser to `pinconf_generic_dt_node_to_map_all`. The old parser read `ralink,group` and `ralink,function`; the generic parser read `groups` and `function`. Our properties survived compilation into a perfectly valid DTB, then meant nothing to the runtime parser.

The fix was to carry both spellings:

```dts
default {
    ralink,group = "ephy", "wled", "pa", "i2c", "wdt", "uartf";
    ralink,function = "gpio";
    groups = "ephy", "wled", "pa", "i2c", "wdt", "uartf";
    function = "gpio";
};
```

Each parser reads its own pair and ignores the other. One overlay can therefore serve both sides of the boundary without a version-specific device tree.

After rebuilding, the runtime pinmux showed pins 1 and 2 assigned to GPIO in the `i2c` group. `spid` and `usbexecd` stayed up, the POWER LED became steady, and the host could list the board.

A valid device tree is not proof that the driver understood it. That was becoming a recurring theme.

## 22.03: the right device, at the wrong time

The 22.03 image carried those fixes into kernel 5.10. The partition split worked. The SPI controller registered. Eventually, `/dev/spidev1.0` existed.

But after boot, neither bridge daemon was running.

The word "eventually" was the problem. In this build, `spidev` had become a loadable module. Its device node appeared around thirteen seconds into boot, after our service launcher had already tried to use it.

`spid-start` selected the first `/dev/spidev*` node and immediately launched the daemon. If there was no node, the daemon failed. procd retried quickly, hit its respawn limit, and gave up before the module finished loading.

By the time a shell was available, the missing dependency was present and the service had stopped trying. Looking only at the final filesystem state would miss the failure entirely.

Manually starting the service after the node appeared brought the bridge up. That separated an ordering problem from a broken daemon or SPI transfer path.

The fix was a bounded wait in `spid-start`: poll for the device node for up to about thirty seconds before launching `spid`. Older releases pass immediately; module-based releases wait for the thing they actually need. There was no reason to rewrite the bridge or turn service retries into an unlimited crash loop.

The rebuilt image brought both daemons up at boot without manual intervention.

There was a separate first-boot wrinkle: formatting the empty JFFS2 overlay was slow, and the record includes a one-off module-load Oops and radio errors on that slow boot. Subsequent boots were clean. Those observations stayed in the progress log as watch-items, not proof that every networking path was healthy or that the wait loop had fixed an unrelated kernel fault.

## 23.05: the warning finally becomes a refusal

The generic-spidev warning had followed us through several releases. At 23.05, with kernel 5.15, it stopped being harmless.

The driver now rejected a device-tree node containing:

```dts
compatible = "spidev";
```

`spidev_of_check()` returned an error, and `/dev/spidev1.0` never appeared. Waiting longer would not help this time.

The build harness changed the coprocessor node to:

```dts
compatible = "rohm,dh2228fv";
```

That is an entry accepted by the driver's allowlist, not a claim that the SAMD21 has become a ROHM DAC. It is the compatibility workaround used by this project to obtain a userspace SPI device.

Unlike the pinctrl properties, these strings could not simply be listed together. The newer check rejects `"spidev"` anywhere in the compatible list, while the older validated images needed the bare string for their binding path. The harness therefore rewrites the copied device tree only for kernel 5.15 and later.

The device node's name remains `/dev/spidev1.0`; its compatible does not change the bus and chip-select numbering.

On hardware, the node reappeared, the refusal disappeared from the log, and the bridge started at boot. The CS1 patch also needed a mechanical path update because the pinctrl source had moved. Same hardware correction, different source-tree address.

This was exactly the payoff of deferring a predicted fix until evidence demanded it. We now knew which release crossed the boundary instead of attributing every missing bridge to the same warning.

## 24.10: the flash that looked erased

The 24.10 rung was supposed to carry those fixes into kernel 6.6. It instead produced a root-filesystem panic.

This looked superficially like 19.07, but the evidence was different. The firmware partition had split into `kernel`, `rootfs`, and `rootfs_data`. Linux had selected the root device. It could not mount what it read from it.

The validated incremental image here was **24.10.0 / kernel 6.6.73**, not the 6.6.144 build from the original one-shot attempt. Keeping those experiments separate matters.

The boot log eventually reached:

```text
VFS: Cannot open root device "" or unknown-block(31,5): error -5
Kernel panic - not syncing: VFS: Unable to mount root fs
```

We needed to inspect Linux without depending on the filesystem it could not mount. An initramfs diagnostic image supplied a RAM-root shell, making the flash readable as evidence rather than a prerequisite for getting a shell.

Or, more accurately, it made the *broken reads* observable.

Reading the rootfs returned `0xFF`. Reading the bootloader, factory partition, and kernel returned `0xFF` too. A 256 KiB sample had the same checksum as 256 KiB of erased bytes. Raw MTD and block-device reads agreed because both were returning the same nonsense.

That ruled out the rootfs partition's alignment as a sufficient explanation. The problem was not confined to the root filesystem.

Yet U-Boot could read and load the kernel from that same chip. Linux also identified the flash correctly during probing. The contents were not simply gone.

There was a convincing false lead. SPI-NOR debug information showed the core selecting the native four-byte read opcode `0x13`, and we suspected an incompatibility with the controller's transfer path. That selection was a real observation. The conclusion that the opcode caused the failed reads was wrong.

The progress log retains that theory, followed by the finding that superseded it. It is worth keeping the distinction: observing a suspicious setting is not the same as proving it caused the failure.

## Two controllers, one reset

The MT7620 exposes the flash controller at `spi@b00` and the coprocessor controller at `spi@b40`. They share a reset line.

The older driver guarded its hardware reset so that shared block was reset only once. During the 6.6 driver refactor to device-managed APIs, that guard disappeared.

The resulting sequence explained the otherwise contradictory evidence:

1. The flash controller probed, reset the block, and initialised it. Flash identification worked.
2. The coprocessor controller probed and pulsed the same reset again.
3. That second reset wiped the already-initialised flash controller's configuration. Subsequent data reads returned `0xFF`.

The transfer function could look unchanged while the state it depended on had been destroyed in `probe()`.

The fix restored the shared-reset-once guard in `822-SPI-rt2880-reset-shared-spi-block-once.patch`. It did not change the flash contents or force a different read opcode.

After rebuilding, the rootfs returned real bytes, its first bytes showed the squashfs magic `hsqs`, and Linux mounted it. The radio also recognised its RF chipset again: its factory calibration reads had been another victim of the broken flash path.

The firmware had looked erased because Linux was reading it incorrectly. Rewriting more flash would have attacked the wrong layer.

## GPIO survives; its address changes

There was a second, independent 6.6 failure waiting behind the boot problem:

```text
export_store: invalid GPIO 2
```

This still was not the predicted removal of sysfs GPIO. `CONFIG_GPIO_SYSFS` remained enabled. What changed was the bank's global numbering.

The rewritten Ralink GPIO driver used `bgpio_init()` with dynamic base allocation rather than preserving the old device-tree base. On this board, bank zero moved from global base 0 to 512.

The handshake lines were still hardware offsets 2 and 1 within that bank. Passing global numbers `2 1` was now wrong; the observed correct values were `514 513`.

Hard-coding those new numbers would repeat the original mistake. Instead, the launcher finds the gpiochip whose label ends in `600.gpio`, reads its base, and adds the two offsets before invoking `spid`.

At base zero it produces the old arguments. At base 512 it produces:

```text
spid /dev/spidev1.0 514 513 /var/run/tessel
```

The rebuilt 24.10 image passed two distinct gates: the reset fix let Linux mount root, and the GPIO resolver let the bridge stay up. They landed in one image but repaired different stages of startup.

## 25.12: the top of this ladder

The final hop was not just another 6.6 build. OpenWrt 25.12.5 used kernel **6.12.94**.

Source inspection showed that both 6.6 fixes were still needed. The reset patch required a 6.12-specific context update around the renamed controller-registration API; its intent was unchanged. The GPIO resolver carried forward as it was.

The harness also needed an explicit split between the 6.6 and 6.12 patch directories. A correct patch sitting in a directory the build never reads is not a fix.

The final recorded hardware gate showed real rootfs bytes and `hsqs`, a mounted squashfs root, the recognised RF chipset, `/dev/spidev1.0`, and steady `spid` and `usbexecd` processes. The launcher again resolved the handshake lines to `514 513`.

There is a qualification to the USB results: the progress table marks the later hops validated but notes that host CLI operations could hit the familiar endpoint stall after console use and need a power cycle. The on-device bridge evidence is explicit; it should not be retold as an uninterrupted host-command success.

Across the whole ladder, `CONFIG_GPIO_SYSFS` persisted. We never needed the anticipated libgpiod port. That is a finding about these images, not a promise that a deprecated interface will last forever.

## A newer OS is not the whole Tessel

That closed eight upgrade hops across nine releases, from the factory 15.05 baseline to 25.12.

It did not establish that every peripheral or networking mode was production-ready. It established that the OS could boot and the bridge could survive the kernel boundaries, with failures isolated well enough to explain and repair.

Copilot's useful contribution was not predicting every break. Several predictions were wrong. It was helping turn each failed gate into a narrower experiment: inspect the runtime pinmux, start the daemon after its dependency exists, read flash from RAM, and compare initialisation rather than just transfer code.

The board still needed to run JavaScript. The eventual production image used soft-float Node 8.11.3, which is not the runtime upgrade anyone dreams of in 2026. Getting there on a CPU without a hardware FPU is the next story.

## Sources and evidence

- [Incremental upgrade roadmap](https://github.com/aaronpowell/tessel-2-revive/blob/cac5cac36b957ba2f68dd242692a5362b099815e/docs/openwrt-incremental-upgrade.md). Its early predictions are superseded by the later findings.
- [Upgrade progress log](https://github.com/aaronpowell/tessel-2-revive/blob/cac5cac36b957ba2f68dd242692a5362b099815e/docs/openwrt-upgrade-progress.md), especially hops 4-8, the superseded opcode diagnosis, and the USB endpoint qualification.
- [Build harness](https://github.com/aaronpowell/tessel-2-revive/blob/cac5cac36b957ba2f68dd242692a5362b099815e/build/openwrt-incremental/build.sh), [device tree](https://github.com/aaronpowell/tessel-2-revive/blob/cac5cac36b957ba2f68dd242692a5362b099815e/build/openwrt-incremental/overlay/dts/Tessel.dts), and [bridge launcher](https://github.com/aaronpowell/tessel-2-revive/blob/cac5cac36b957ba2f68dd242692a5362b099815e/build/openwrt-incremental/overlay/tessel-tools/files/spid-start).
- Shared-reset patches for [6.6](https://github.com/aaronpowell/tessel-2-revive/blob/cac5cac36b957ba2f68dd242692a5362b099815e/build/openwrt-incremental/overlay/patches/ramips/patches-6.6/822-SPI-rt2880-reset-shared-spi-block-once.patch) and [6.12](https://github.com/aaronpowell/tessel-2-revive/blob/cac5cac36b957ba2f68dd242692a5362b099815e/build/openwrt-incremental/overlay/patches/ramips/patches-6.12/822-SPI-rt2880-reset-shared-spi-block-once.patch).
- [Production image record](https://github.com/aaronpowell/tessel-2-revive/blob/cac5cac36b957ba2f68dd242692a5362b099815e/docs/production-image-and-release.md), for the Node 8 context that follows the OS ladder.
