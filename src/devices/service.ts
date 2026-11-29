import { StepId, type Z80Cpu } from "@dcorp80/z80cpu";
import type { Device } from "../machine/devices";
import {
  DOS_RETURN,
  KEYBOARD_INSTRUCTION,
  KEYBOARD_POLL,
  ServiceRom,
  TAPE_ENTRY,
  TAPE_RET,
} from "../rom/serviceRom";
import type { Spectrum48CapsLock } from "../rom/spectrum48CapsLock";
import type { Spectrum48Tape } from "../rom/spectrum48Tape";
import { MENU_128_POLL } from "../rom/spectrum128Tape";
import type { TapeDeck } from "../rom/tapeDeck";
import type { TrdosService } from "../rom/trdos";
import type { BetaDisk } from "./betaDisk";
import { type BankedMemory, ExtensionRom } from "./memory";

/** CPU-only service ROM. Host inspection and raster fetches use the guest banks. */
export class ServiceDevice implements Device {
  readonly id = "service";
  private readonly rom = new ServiceRom();
  private readonly keyboardInstruction: boolean[];
  get snapshotRom() {
    return this.rom.page;
  }
  get routineActive() {
    return this.end >= 0;
  }
  private end = -1;
  private resumeAt = -1;
  private dosReturnEnd = -1;
  private tapeReturn?: Spectrum48Tape;
  readonly interruptAcknowledge = () => this.suspend();
  readonly cpuReads = [
    {
      firstPage: 0,
      lastPage: 0x3f,
      read: (address: number, opcode: boolean, cpu: Z80Cpu) => {
        const byte = this.readRom(address, opcode, cpu);
        if (opcode && this.disk.waitingForMagicFetch && this.end < 0)
          this.disk.signalMagic(cpu);
        return byte;
      },
    },
    {
      firstPage: 0x40,
      lastPage: 0xff,
      opcodeOnly: true,
      read: (_address: number, _opcode: boolean, cpu: Z80Cpu) => {
        if (this.end >= 0) this.suspend();
        else if (this.disk.waitingForMagicFetch) this.disk.signalMagic(cpu);
        return undefined;
      },
    },
  ];

  constructor(
    private readonly paging: BankedMemory,
    private readonly disk: BetaDisk,
    private readonly dos: TrdosService,
    private readonly tapes: TapeDeck,
    private readonly capsLock: Spectrum48CapsLock,
  ) {
    paging.registerRom(ExtensionRom.Service, this.rom.page);
    this.keyboardInstruction = paging.romPages.map((rom) =>
      KEYBOARD_INSTRUCTION.every((byte, i) => rom[KEYBOARD_POLL + i] === byte),
    );
  }

  // A flash trap can start on the very next M1. Let its real RET finish
  // before the Magic handler saves a PC or registers from inside slot 3.
  get mayEnterServiceRoutine(): boolean {
    return this.end >= 0 || this.tapes.loader.blockCount > 0;
  }

  private readRom(
    address: number,
    opcode: boolean,
    cpu: Z80Cpu,
  ): number | undefined {
    // NMI performs a throwaway M1 at the interrupted PC. RETN refetches that
    // same address, so this cycle must neither enter nor advance a service.
    if (opcode && cpu.nextStep === StepId.NMI_M1_T2_0) {
      this.suspend();
      return undefined;
    }
    if (this.end >= 0) {
      if (this.tapeReturn && !this.tapeReturn.returnPending) this.leave();
      else if (
        address === this.resumeAt &&
        (opcode || this.paging.cpuRomSlot === ExtensionRom.Service)
      ) {
        if (this.paging.cpuRomSlot !== ExtensionRom.Service)
          this.paging.selectCpuRom(ExtensionRom.Service);
        if (opcode && address === DOS_RETURN && this.dosReturnEnd >= 0) {
          // Only the emulated DOS command hands off here. A real ROM uses Beta's M1 latch.
          this.disk.dosEnabled = false;
        }
        // A data read of the RET byte does not execute the return.
        if (
          !opcode &&
          address === this.end &&
          (this.tapeReturn || this.end === this.dosReturnEnd)
        )
          return undefined;
        return this.advanceRoutine(address);
      } else if (opcode) this.suspend();
      else if (this.paging.cpuRomSlot === ExtensionRom.Service)
        return undefined;
    }

    if (this.disk.dosEnabled) {
      if (this.disk.rom) return undefined;
      if (!opcode) this.dos.required();
      this.dosReturnEnd = this.dos.execute(address, cpu, this.rom);
      return this.enter(address, address + 3);
    }
    if (!opcode) return undefined;
    switch (address) {
      case KEYBOARD_POLL:
        this.dos.basicReady();
        this.capsLock.keyboardPoll();
        this.tapes.loader.poll(address);
        if (
          this.end < 0 &&
          this.capsLock.supported &&
          this.keyboardInstruction[this.paging.romIndex]
        )
          return this.enter(address, address + KEYBOARD_INSTRUCTION.length - 1);
        break;
      case MENU_128_POLL:
        this.tapes.loader.poll(address);
        break;
      case 0x0805:
        if (this.tapes.diskBootstrapLoaded) this.dos.basicReady();
        break;
      case TAPE_ENTRY: {
        if (this.end >= 0) break;
        const tape = this.tapes.loader;
        if (tape.flashLoad(cpu, this.rom)) {
          this.tapeReturn = tape;
          return this.enter(address, TAPE_RET);
        }
      }
    }
    return undefined;
  }

  private enter(start: number, end: number): undefined {
    this.end = end;
    this.resumeAt = start + 1;
    this.paging.selectCpuRom(ExtensionRom.Service);
    return undefined; // The memory claim supplies the opcode from the newly selected bank.
  }
  private advanceRoutine(address: number): number | undefined {
    this.resumeAt = address + 1;
    if (address !== this.end) return undefined;
    if (this.dosReturnEnd >= 0 && this.end !== this.dosReturnEnd) {
      // JP operands have been sampled. The following M1 executes the return in slot 3.
      this.resumeAt = DOS_RETURN;
      this.end = this.dosReturnEnd;
      return undefined;
    }
    // Latch the last byte before restoring the guest bank for the Z80's stack reads.
    const byte = this.paging.cpuRom[address];
    this.leave();
    return byte;
  }
  private suspend(): void {
    if (this.paging.cpuRomSlot === ExtensionRom.Service)
      this.paging.selectCpuRom();
  }
  private leave(): void {
    this.suspend();
    this.end = this.resumeAt = this.dosReturnEnd = -1;
    if (this.tapeReturn) this.tapeReturn.returnPending = false;
    this.tapeReturn = undefined;
  }
  romChanged(): void {
    if (this.dosReturnEnd < 0) this.leave();
    this.tapes.romChanged();
    this.capsLock.reset();
  }
  dosChanged(active: boolean): void {
    if (active) {
      this.leave();
      this.tapes.cancelForDos();
    } else this.tapes.romChanged();
    this.capsLock.reset();
  }
  reset(rewindUserTape: boolean): void {
    this.leave();
    this.dos.reset();
    this.capsLock.reset();
    this.tapes.reset(rewindUserTape);
  }
  frame(reset: boolean): void {
    if (this.disk.dosEnabled) return;
    this.tapes.frame();
    if (!reset) this.capsLock.advanceFrame();
  }
}
