import {
    FileManager,
    ReplicationLevel,
    StorageHubClient,
    type HttpClientConfig,
    initWasm
} from '@storagehub-sdk/core';
import {
    MspClient,
} from '@storagehub-sdk/msp-client';
import { ApiPromise, WsProvider } from '@polkadot/api';
import { types } from '@storagehub/types-bundle';
import { TypeRegistry } from '@polkadot/types';
import type { AccountId20, H256 } from '@polkadot/types/interfaces';
import {
    defineChain,
    type PublicClient,
    type WalletClient,
} from 'viem';

const CONFIG = {
    rpcUrl: process.env.NEXT_PUBLIC_DATAHAVEN_RPC_URL || 'https://services.datahaven-testnet.network/testnet',
    wsUrl: process.env.NEXT_PUBLIC_DATAHAVEN_WS_URL || 'wss://services.datahaven-testnet.network/testnet',
    mspUrl: process.env.NEXT_PUBLIC_DATAHAVEN_MSP_URL || 'https://deo-dh-backend.testnet.datahaven-infra.network/',
    filesystemContract: process.env.NEXT_PUBLIC_DATAHAVEN_FILESYSTEM_CONTRACT || '0x0000000000000000000000000000000000000404',
    chainId: parseInt(process.env.NEXT_PUBLIC_DATAHAVEN_CHAIN_ID || '55931'),
    chainName: process.env.NEXT_PUBLIC_DATAHAVEN_CHAIN_NAME || 'DataHaven Testnet',
    currency: {
        name: process.env.NEXT_PUBLIC_DATAHAVEN_CURRENCY_NAME || 'Mock',
        symbol: process.env.NEXT_PUBLIC_DATAHAVEN_CURRENCY_SYMBOL || 'MOCK',
        decimals: 18,
    },
};

const CHAIN_CONFIG = defineChain({
    id: CONFIG.chainId,
    name: CONFIG.chainName,
    nativeCurrency: CONFIG.currency,
    rpcUrls: { default: { http: [CONFIG.rpcUrl] } },
});

export class DataHavenService {
    private static instance: DataHavenService;
    private static BUCKET_ID_KEY = 'n3mus_datahaven_bucket_id';

    private storageHubClient: StorageHubClient | null = null;
    private mspClient: MspClient | null = null;
    private polkadotApi: ApiPromise | null = null;
    private publicClient: PublicClient | null = null;
    private walletClient: WalletClient | null = null;
    private accountAddress: `0x${string}` | null = null;

    private sessionToken: string | undefined = undefined;

    private constructor() { }

    public static getInstance(): DataHavenService {
        if (!DataHavenService.instance) {
            DataHavenService.instance = new DataHavenService();
        }
        return DataHavenService.instance;
    }

    public async initialize(walletClient: WalletClient, publicClient: PublicClient) {
        await initWasm();

        this.walletClient = walletClient;
        this.publicClient = publicClient;

        const addresses = await this.walletClient.getAddresses();
        this.accountAddress = addresses[0];

        try {
            this.storageHubClient = new StorageHubClient({
                rpcUrl: CONFIG.rpcUrl,
                chain: CHAIN_CONFIG,
                walletClient: this.walletClient,
                filesystemContractAddress: CONFIG.filesystemContract as `0x${string}`,
            });

            const wsProvider = new WsProvider(CONFIG.wsUrl);
            this.polkadotApi = await ApiPromise.create({
                provider: wsProvider,
                typesBundle: types,
                noInitWarn: true,
            });

            const httpCfg: HttpClientConfig = { baseUrl: CONFIG.mspUrl };
            const sessionProvider = async () =>
                this.sessionToken
                    ? ({ token: this.sessionToken!, user: { address: this.accountAddress! } } as const)
                    : undefined;

            this.mspClient = await MspClient.connect(httpCfg, sessionProvider);
        } catch (error) {
            console.error('Failed to initialize DataHaven clients:', error);
            throw new Error('DataHaven initialization failed. Please check your network connection.');
        }
    }

    private async authenticate() {
        if (!this.mspClient || !this.walletClient || !this.accountAddress) {
            throw new Error('DataHaven service not initialized');
        }

        if (this.sessionToken) return;

        console.log('Authenticating with DataHaven MSP...');
        const domain = window.location.host;
        const uri = window.location.origin;

        try {
            const siweSession = await this.mspClient.auth.SIWE(
                this.walletClient,
                domain,
                uri
            );
            this.sessionToken = (siweSession as { token: string }).token;
            console.log('DataHaven Authorization Successful');
        } catch (error) {
            console.error('SIWE Authentication failed:', error);
            throw new Error('User rejected authentication request');
        }
    }

    public async uploadFile(
        blob: Blob,
        fileName: string
    ): Promise<{ fileKey: string; receipt: unknown }> {
        if (!this.storageHubClient || !this.mspClient || !this.publicClient || !this.polkadotApi || !this.accountAddress) {
            throw new Error('DataHaven service not initialized');
        }

        const currentChainId = await this.publicClient.getChainId();
        if (currentChainId !== CONFIG.chainId) {
            throw new Error(`Incorrect network. Please connect to ${CONFIG.chainName} (${CONFIG.chainId}). Current: ${currentChainId}`);
        }

        try {
            await this.authenticate();

            let bucketId: string | undefined = localStorage.getItem(DataHavenService.BUCKET_ID_KEY) || undefined;

            const mspInfo = await this.mspClient.info.getInfo();

            const balance = await this.publicClient.getBalance({ address: this.accountAddress });
            if (balance < BigInt("100000000000000")) { // 0.0001 tokens
                console.warn('Low balance detected:', balance);
            }

            if (bucketId) {
                console.log(`Using cached bucket ID: ${bucketId}`);
                // Verify on-chain existence
                try {
                    const bucketData = await this.polkadotApi.query.providers.buckets(bucketId);
                    if (bucketData.isEmpty) {
                        console.warn('Cached bucket not found on-chain. Clearing cache.');
                        localStorage.removeItem(DataHavenService.BUCKET_ID_KEY);
                        bucketId = undefined;
                    }
                } catch (err) {
                    console.warn('Failed to verify cached bucket on-chain', err);
                    // Clear to force re-check via derivation.
                    bucketId = undefined;
                }
            }

            if (!bucketId) {
                console.log('No cached bucket ID found. Checking chain...');
                const bucketName = 'n3mus-payouts'; // Fixed bucket name

                const derivedId = await this.storageHubClient.deriveBucketId(this.accountAddress, bucketName) as string | undefined;
                console.log('[DataHaven Debug] Bucket name:', bucketName);
                console.log('[DataHaven Debug] Derived bucket ID:', derivedId);

                if (derivedId) {
                    bucketId = derivedId;

                    // Check existence via Polkadot API
                    const bucketData = await this.polkadotApi.query.providers.buckets(bucketId);
                    console.log('[DataHaven Debug] Bucket data from chain:', bucketData.isEmpty ? 'EMPTY (not found)' : bucketData.toHuman());

                    if (!bucketData.isEmpty) {
                        console.log('Found existing bucket on-chain:', bucketId);
                        localStorage.setItem(DataHavenService.BUCKET_ID_KEY, bucketId);
                    } else {
                        console.log(`Bucket ${bucketName} not found on-chain. Creating...`);
                        try {
                            const valueProps = await this.mspClient.info.getValuePropositions();
                            console.log('[DataHaven Debug] MSP Info:', JSON.stringify(mspInfo, null, 2));
                            console.log('[DataHaven Debug] Value Propositions:', JSON.stringify(valueProps, null, 2));

                            if (!valueProps.length) {
                                throw new Error('No value propositions available from MSP');
                            }

                            const valuePropId = valueProps[0].id as `0x${string}`;
                            console.log('[DataHaven Debug] Using valuePropId:', valuePropId);
                            console.log('[DataHaven Debug] Using mspId:', mspInfo.mspId);

                            // Get current gas price and add 50% buffer
                            const currentGasPrice = await this.publicClient.getGasPrice();
                            const bufferedGasPrice = (currentGasPrice * BigInt(150)) / BigInt(100);

                            const createTx = await this.storageHubClient.createBucket(
                                mspInfo.mspId as `0x${string}`,
                                bucketName,
                                false, // isPrivate
                                valuePropId,
                                { gasPrice: bufferedGasPrice }
                            );

                            if (!createTx) throw new Error('Failed to create storage bucket: Transaction hash missing');

                            const createReceipt = await this.publicClient.waitForTransactionReceipt({ hash: createTx });

                            // Retrieve BucketID from logs (should match derived, but take from logs to be safe)
                            bucketId = createReceipt.logs[0].topics[2] as string;
                            if (!bucketId) throw new Error('Could not retrieve Bucket ID from creation logs');

                            localStorage.setItem(DataHavenService.BUCKET_ID_KEY, bucketId);
                        } catch (error) {
                            console.error('Bucket creation failed:', error);
                            if ((error as Error).message.includes('User rejected')) {
                                throw new Error('User rejected bucket creation transaction');
                            }

                            // Optimistic Fallback:
                            // If creation failed with generic RPC error, it might be "Already Exists" or RPC lag.
                            // Assume it exists and try to proceed with derivedId.
                            console.warn('Bucket creation failed. Attempting to proceed with Derived ID assuming existence...');
                            bucketId = derivedId;
                            localStorage.setItem(DataHavenService.BUCKET_ID_KEY, bucketId);
                        }
                    }
                }
            }

            const fileManager = new FileManager({
                size: blob.size,
                stream: () => blob.stream() as unknown as ReadableStream<Uint8Array>
            });

            const fingerprint = await fileManager.getFingerprint();

            // Extract Peer IDs & Limit to 3 (Optimization)
            const peerIds = (mspInfo.multiaddresses ?? [])
                .map((addr: string) => addr.split('/p2p/').pop())
                .filter((id): id is string => !!id)
                .slice(0, 3); // LIMIT TO 3 PEERS

            if (!peerIds.length) throw new Error('No MSP peer IDs found');

            try {
                // Get current gas price and add 50% buffer for storage request too
                const currentGasPrice = await this.publicClient.getGasPrice();
                const bufferedGasPrice = (currentGasPrice * BigInt(150)) / BigInt(100);

                const txHash = await this.storageHubClient.issueStorageRequest(
                    bucketId as `0x${string}`,
                    fileName,
                    fingerprint.toHex() as `0x${string}`,
                    BigInt(blob.size),
                    mspInfo.mspId as `0x${string}`,
                    peerIds,
                    ReplicationLevel.Custom,
                    1,
                    { gasPrice: bufferedGasPrice }
                );

                if (!txHash) throw new Error('Storage request transaction hash missing');
                await this.publicClient.waitForTransactionReceipt({ hash: txHash });

            } catch (error) {
                console.error('Storage Request failed:', error);
                if ((error as Error).message.includes('User rejected')) {
                    throw new Error('User rejected storage request transaction');
                }
                throw new Error('Failed to issue storage request. Network or funds issue.');
            }

            try {
                const registry = new TypeRegistry();
                const owner = registry.createType('AccountId20', this.accountAddress) as AccountId20;
                const bucketIdH256 = registry.createType('H256', bucketId) as H256;

                const fileKey = await fileManager.computeFileKey(owner, bucketIdH256, fileName);

                // Wait for the storage request to be available on-chain (retry logic)
                for (let i = 0; i < 5; i++) {
                    const check = await this.polkadotApi.query.fileSystem.storageRequests(fileKey);
                    if (!check.isEmpty) break;
                    await new Promise((resolve) => setTimeout(resolve, 2000));
                }
                const storageRequest = await this.polkadotApi.query.fileSystem.storageRequests(fileKey);
                if (storageRequest.isEmpty) throw new Error('Storage request not found on chain after transaction');

                const uploadReceipt = await this.mspClient.files.uploadFile(
                    bucketId as string,
                    fileKey.toHex(),
                    await fileManager.getFileBlob(),
                    this.accountAddress,
                    fileName
                );

                return { fileKey: fileKey.toHex(), receipt: uploadReceipt };

            } catch (error) {
                console.error('Upload verification or transmission failed:', error);
                throw new Error(`Upload failed during verification/transmission: ${(error as Error).message}`);
            }
        } finally {
            // No network restore needed
        }
    }
}
