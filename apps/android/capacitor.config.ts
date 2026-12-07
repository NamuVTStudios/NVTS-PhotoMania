interface CapacitorProjectConfig {
    appId: string;
    appName: string;
    webDir: string;
    [key: string]: unknown;
}

const config = {
    appId: 'com.namuvt.nvts.photomania',
    appName: 'NVTS-PhotoMania',
    webDir: '../web/dist',
} satisfies CapacitorProjectConfig;

export default config;
