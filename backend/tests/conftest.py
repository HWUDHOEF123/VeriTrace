def pytest_configure(config):
    config.addinivalue_line("markers", "live_llm: calls the configured external model")
