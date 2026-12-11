def greet(name):
    return f"Hello, {name}!"


def shout(name):
    return greet(name).upper()


# Deliberate issue for Sonar to find, in code no test covers.
def whisper(name):
    quiet = name.lower()
    return greet(name).lower()
