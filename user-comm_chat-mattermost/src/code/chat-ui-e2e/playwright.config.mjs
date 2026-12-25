export default {
    testDir: '.',
    testMatch: '*.spec.mjs',
    workers: 1,
    retries: 0,
    timeout: 90000,
    expect: {timeout: 20000},
    reporter: [['list']],
    use: {baseURL: 'http://localhost:8065', trace: 'retain-on-failure', screenshot: 'only-on-failure'},
};
