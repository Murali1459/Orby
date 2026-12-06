"""
Simple parameterized greeting script.

Prints "hello <name>" for the configured number of iterations.
"""
ARGS = {"name": {"default": "world", "type": "str", "help": "who to greet"}, "times": {"default": 1, "type": "int"}}
for _ in range(args["times"]):
    print("hello", args["name"])