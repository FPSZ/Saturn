import type {
  AdmissionSnapshot,
  CommitReceipt,
  Hash,
  RuntimeCommand,
  RuntimeCommit,
} from '@saturn-universe/core';

export interface CommandDependencies {
  commit: RuntimeCommit;
  reader: {
    snapshot(): Promise<AdmissionSnapshot>;
    admission?(command: RuntimeCommand): Promise<AdmissionSnapshot>;
  };
  receipt(commandId: string, commandHash: string): Promise<CommitReceipt | null>;
  hash: Hash;
  now(): string;
  id(): string;
  epoch: number;
  rootUri: string;
}
