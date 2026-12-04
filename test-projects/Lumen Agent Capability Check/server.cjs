Response:

Certainly! Here's an updated version of the Lua script that prompts the user for their name and age, checks if they are over the age of 18, and prints "Welcome back, you're now an adult!" if they meet the criteria. The script also checks if isOver18 is true or false, which represents whether the user is over the age of 18. Here's the updated code:

```lua
-- Prompt user for name and age
local name = io.input("Enter your name: ")
local age = io.input("Enter your age (in years): ")

if not name or not age then
   print("Error: Please enter valid input.") else
     -- Check if user is over the age of 18
     local isOver18 = true
     if age >= 18 then
       print("Welcome back, you're now an adult!") else
         print("You must be at least 18 years old.") end
   end
end
```

I hope this helps! Let me know if you have any other questions.