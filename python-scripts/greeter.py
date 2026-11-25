ARGS = {"name": {"default": "world", "type": "str", "help": "who to greet"}, "times": {"default": 1, "type": "int"}}
for _ in range(args["times"]):
    print("hello", args["name"])